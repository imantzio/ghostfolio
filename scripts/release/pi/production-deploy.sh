#!/usr/bin/env bash
set -Eeuo pipefail
HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/production-common.sh"
need docker; need python3; need flock; need git
MODE="${1:---dry-run}"
[[ "$MODE" == --dry-run || "$MODE" == --apply ]] || fail 'Usage: production-deploy.sh [--dry-run|--apply]'
MANIFEST="$HERE/releases/production-candidate.json"
[[ -f "$MANIFEST" ]] || fail 'Missing release manifest'
readarray -t CANDIDATE < <(python3 - "$MANIFEST" <<'PY'
import json,re,sys
m=json.load(open(sys.argv[1]))
assert m['status']=='candidate' and m['production_approved'] is False
assert m['source_branch']=='develop' and m['production_branch']=='production'
assert m['staging_verified'] is True
assert re.fullmatch(r'[0-9a-f]{40}',m['source_commit'])
assert re.fullmatch(r'ghcr\.io/imantzio/ghostfolio@sha256:[0-9a-f]{64}',m['image'])
print(m['source_commit']);print(m['previous_production_commit']);print(m['image'])
PY
)
(( ${#CANDIDATE[@]} == 3 )) || fail 'Invalid manifest'
SHA="${CANDIDATE[0]}"; PREVIOUS_COMMIT="${CANDIDATE[1]}"; IMAGE="${CANDIDATE[2]}"
[[ "$(git -C "$SOURCE_DIR" rev-parse develop)" == "$SHA" ]] || fail 'Local develop changed'
[[ "$(git -C "$SOURCE_DIR" rev-parse origin/develop)" == "$SHA" ]] || fail 'origin/develop differs (fetch separately first)'
[[ "$(git -C "$SOURCE_DIR" rev-parse production)" == "$PREVIOUS_COMMIT" ]] || fail 'Production branch changed'
[[ "$(cat "$HERE/state/staging/last-image.txt")" == "$IMAGE" ]] || fail 'Staging last image differs'
[[ "$(docker inspect ghostfolio-staging-ghostfolio-1 --format '{{.Config.Image}}')" == "$IMAGE" ]] || fail 'Staging running image differs'
[[ "$(docker image inspect "$IMAGE" --format '{{.Architecture}}')" == arm64 ]] || fail 'Not arm64'
[[ "$(health_of)" == healthy ]] || fail 'Production must start healthy'
[[ "$(docker inspect ghostfolio-staging-ghostfolio-1 --format '{{.State.Running}}')" == true ]] || fail 'Staging container not running'
(cd "$ROOT" && "${COMPOSE[@]}" config --quiet)
OLD_IMAGE="$(image_of)"
NETWORK="$(production_network)"
echo "Candidate commit: $SHA"
echo "Candidate image:  $IMAGE"
echo "Old image:        $OLD_IMAGE"
echo "Network:          $NETWORK"
echo "Production:       $(health_of)"
if [[ "$MODE" == --dry-run ]]; then
  echo 'DRY RUN ONLY: no backup, migration, Docker restart, Git edit or release change.'
  echo 'Full backup restore check and migrations occur ONLY after explicit --apply approval.'
  exit 0
fi
fail 'Source-only kit: production apply remains blocked pending explicit bootstrap and rehearsal'
lock_production
[[ -t 0 ]] || fail 'Interactive terminal required for production deployment'
echo 'This WILL stop production Ghostfolio, migrate its database and change the released image.'
read -r -p "Type DEPLOY ${SHA:0:12} to continue: " APPROVAL
[[ "$APPROVAL" == "DEPLOY ${SHA:0:12}" ]] || fail 'Not approved'
# No automatic destructive rollback. Recovery requires separate explicit authorization.
ID="$(date -u +%Y%m%dT%H%M%SZ)-$$"
RUN="$STATE/$ID"; mkdir -m 700 "$RUN"
DUMP="$BACKUP_DIR/production-before-$ID.dump"
[[ ! -e "$DUMP" ]] || fail 'Backup filename already exists'
[[ ! -e "$RUN/release-before.env" ]] || fail 'Release snapshot already exists'
printf '%s\n' "$OLD_IMAGE" > "$RUN/previous-image.txt"
printf '%s\n' "$IMAGE" > "$RUN/candidate-image.txt"
printf '%s\n' "$SHA" > "$RUN/source-commit.txt"
printf '%s\n' "$DUMP" > "$RUN/production-backup-path.txt"
cp -- "$ROOT/config/releases.env" "$RUN/release-before.env"
chmod 600 "$RUN/release-before.env"
printf '%s\n' 'started' > "$RUN/status.txt"
echo "Recovery record: $RUN"
echo '[1/5] Stop ONLY production Ghostfolio (freeze application writes)'
(cd "$ROOT" && "${COMPOSE[@]}" stop ghostfolio)
echo '[2/5] Fresh production backup of stopped application'
docker exec "$PROD_DB" pg_dump -U ghostfolio -d ghostfolio -Fc > "$DUMP"
[[ -s "$DUMP" ]] || fail 'Empty backup'
echo '[3/5] Real restore verification on isolated staging DB'
verify_dump_on_staging "$DUMP"
# Existing app environment is captured after stop; still inspectable. Secrets never printed.
TMP_ENV="$(mktemp "$STATE/.prisma-env.XXXXXXXX")"
trap 'rm -f -- "${TMP_ENV:-}"' EXIT
write_current_app_env "$TMP_ENV"
echo '[4/5] Run Prisma migrate deploy with candidate image'
# Explicit shell entrypoint bypasses normal app startup/seed.
docker run --rm --network "$NETWORK" --env-file "$TMP_ENV" \
  --entrypoint /bin/sh -w /ghostfolio/apps/api "$IMAGE" -c 'npx prisma migrate deploy' || {
  printf '%s\n' 'migration_failed_manual_recovery_required' > "$RUN/status.txt"
  fail "Migration failed. Production app remains stopped. Recovery record: $RUN"
}
rm -f "$TMP_ENV"; trap - EXIT
echo '[5/5] Update one image setting; recreate ONLY Ghostfolio'
set_release_image "$IMAGE" "$RUN/release-before.env"
(cd "$ROOT" && "${COMPOSE[@]}" config --quiet)
(cd "$ROOT" && "${COMPOSE[@]}" up -d --no-deps --force-recreate ghostfolio) || {
  printf '%s\n' 'recreate_failed_manual_recovery_required' > "$RUN/status.txt"
  fail "Recreate failed; manual recovery required. Record: $RUN"
}
if ! wait_healthy; then
  printf '%s\n' 'unhealthy_manual_recovery_required' > "$RUN/status.txt"
  fail "Health check failed. No automatic DB restore. Recovery record: $RUN"
fi
[[ "$(image_of)" == "$IMAGE" ]] || fail 'Running container image mismatch'
printf '%s\n' 'success' > "$RUN/status.txt"
echo "DEPLOY SUCCESS. Recovery record: $RUN"
echo 'NOTE: promotion of the production Git branch is a separate reviewed action.'
