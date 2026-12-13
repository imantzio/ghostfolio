#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
if [[ "${1:-}" != staging ]]; then
  echo 'Only staging is enabled. Production is deliberately blocked pending rollback validation.' >&2
  exit 2
fi
shift
REFRESH=1
BUILD=1
for arg in "$@"; do
  case "$arg" in
    --no-refresh) REFRESH=0;;
    --no-build) BUILD=0;;
    *) echo "Unknown flag: $arg" >&2; exit 2;;
  esac
done
[[ -f "$HERE/deploy.env" ]] || { echo "Missing $HERE/deploy.env" >&2; exit 2; }
# trusted administrator-maintained configuration file
source "$HERE/deploy.env"
SOURCE_BRANCH="${SOURCE_BRANCH:-develop}"
: "${REPOSITORY:?}" "${SOURCE_DIR:?}" "${BACKUP_DIR:?}" "${STAGING_SECRET_FILE:?}" "${STAGING_DB_CONTAINER:?}" "${STAGING_NETWORK:?}" "${STAGING_IMAGE_REPOSITORY:?}"
STATE="$HERE/state/staging"
mkdir -p "$STATE/logs" "$BACKUP_DIR"
chmod 700 "$STATE" "$STATE/logs" "$BACKUP_DIR"
exec 9>"$STATE/.deploy.lock"
if ! flock -n 9; then
  echo 'Staging deployment already running; refusing concurrent deploy.' >&2
  exit 1
fi
for tool in docker gh python3 curl timeout; do
  command -v "$tool" >/dev/null || { echo "Missing tool: $tool" >&2; exit 2; }
done
ID="staging-$(date -u +%Y%m%dT%H%M%SZ)-$$"
LOG="$STATE/logs/$ID.log"
touch "$LOG"; chmod 600 "$LOG"
# command output kept in restricted file, not sent back verbatim to browser
exec > >(tee -a "$LOG") 2>&1
step=0
stage=preflight
report() { python3 "$HERE/status.py" "$STATE" "$ID" "$1" "$stage" "$step" "$2"; printf '[%s] %s: %s\n' "$(date -u +%FT%TZ)" "$stage" "$2"; }
on_error() { local code=$?; report failed "Deployment failed at $stage (exit $code). See restricted logs."; exit "$code"; }
trap on_error ERR
report running 'Deployment started'
cd "$SOURCE_DIR"
[[ "$(git branch --show-current)" == "$SOURCE_BRANCH" ]] || { echo 'Wrong source branch'; false; }
[[ -z "$(git status --porcelain)" ]] || { echo 'Source tree not clean'; false; }
git fetch origin "$SOURCE_BRANCH"
[[ "$(git rev-parse HEAD)" == "$(git rev-parse origin/"$SOURCE_BRANCH")" ]] || { echo 'Local Git not synced'; false; }
SHA="$(git rev-parse HEAD)"
[[ "${#SHA}" == 40 ]] || { echo 'Invalid SHA'; false; }
docker inspect "$STAGING_DB_CONTAINER" >/dev/null
[[ "$(docker network inspect "$STAGING_NETWORK" --format '{{.Internal}}')" == true ]] || { echo 'Staging DB network must be internal'; false; }
step=1; stage=preflight; report running "Preflight OK for $SHA"

if (( BUILD )); then
  stage=ci_validation; report running 'Triggering GitHub Actions CI and ARM64 build'
  START="$(date -u +%s)"
  gh workflow run build-code.yml -R "$REPOSITORY" --ref "$SOURCE_BRANCH"
  RUN_ID=''
  for i in $(seq 1 36); do
    RUN_ID="$(gh run list -R "$REPOSITORY" --workflow build-code.yml --branch "$SOURCE_BRANCH" --event workflow_dispatch --limit 20 --json databaseId,headSha,createdAt | python3 -c '
import datetime,json,sys
sha,start=sys.argv[1],int(sys.argv[2])
a=json.load(sys.stdin)
for v in a:
 t=datetime.datetime.fromisoformat(v["createdAt"].replace("Z","+00:00")).timestamp()
 if v["headSha"]==sha and t>=start-10:
  print(v["databaseId"]);break
' "$SHA" "$START")"
    [[ -n "$RUN_ID" ]] && break
    sleep 5
  done
  [[ -n "$RUN_ID" ]] || { echo 'Could not identify triggered GitHub run'; false; }
  echo "GitHub run: $RUN_ID"
  timeout 3600 gh run watch "$RUN_ID" -R "$REPOSITORY" --exit-status
else
  stage=ci_validation; report running 'CI trigger skipped (--no-build): use only for an already-tested commit'
fi
step=2; stage=image; report running 'Pulling immutable staging image'
if [[ -n "${STAGING_IMAGE_DIGEST:-}" ]]; then
  IMAGE_REF="$STAGING_IMAGE_DIGEST"
  DIGEST_PREFIX="$STAGING_IMAGE_REPOSITORY@sha256:"
  [[ "$IMAGE_REF" == "$DIGEST_PREFIX"* && "${IMAGE_REF#"$DIGEST_PREFIX"}" =~ ^[0-9a-f]{64}$ ]] || {
    echo 'STAGING_IMAGE_DIGEST must be the configured staging repository followed by @sha256: and 64 lowercase hex characters'
    false
  }
else
  IMAGE_REF="$STAGING_IMAGE_REPOSITORY:staging-$SHA"
fi
docker pull "$IMAGE_REF"
ARCH="$(docker image inspect "$IMAGE_REF" --format '{{.Architecture}}')"
[[ "$ARCH" == arm64 ]] || { echo "Unexpected image architecture: $ARCH"; false; }
DIGEST="$(docker image inspect "$IMAGE_REF" --format '{{index .RepoDigests 0}}')"
[[ "$DIGEST" == "$STAGING_IMAGE_REPOSITORY@sha256:"* ]] || { echo "Cannot verify digest: $DIGEST"; false; }
if [[ -n "${STAGING_IMAGE_DIGEST:-}" ]]; then
  [[ "$DIGEST" == "$STAGING_IMAGE_DIGEST" ]] || { echo 'Resolved image digest differs from STAGING_IMAGE_DIGEST'; false; }
fi
export STAGING_IMAGE="$DIGEST" STAGING_SECRET_FILE
report running "Verified arm64 image digest: ${DIGEST##*@}"

step=3; stage=backup; report running 'Backing up production and existing staging databases'
TS="$(date -u +%Y%m%dT%H%M%SZ)"
PROD_DUMP="$BACKUP_DIR/production-$TS.dump"
docker exec smart-house-pi-postgres pg_dump -U ghostfolio -d ghostfolio -Fc > "$PROD_DUMP"
[[ -s "$PROD_DUMP" ]]
docker exec -i "$STAGING_DB_CONTAINER" pg_restore -l < "$PROD_DUMP" >/dev/null
if (( REFRESH )); then
  STAGE_DUMP="$BACKUP_DIR/staging-$TS.dump"
  docker exec "$STAGING_DB_CONTAINER" pg_dump -U ghostfolio -d ghostfolio -Fc > "$STAGE_DUMP"
  docker exec -i "$STAGING_DB_CONTAINER" pg_restore -l < "$STAGE_DUMP" >/dev/null
fi
report running 'Backup archives written and TOC verified (not a full restore test)'

if (( REFRESH )); then
  step=4; stage=restore; report running 'Refreshing staging only from production backup'
  [[ "$STAGING_DB_CONTAINER" == ghostfolio-staging-postgres ]] || { echo 'Unsafe staging database name'; false; }
  # Stop staging application before replacing its database.
  docker compose --project-name ghostfolio-staging -f "$HERE/compose.staging.yaml" stop ghostfolio
  docker exec "$STAGING_DB_CONTAINER" dropdb -U ghostfolio --if-exists --force ghostfolio
  docker exec "$STAGING_DB_CONTAINER" createdb -U ghostfolio ghostfolio
  docker exec -i "$STAGING_DB_CONTAINER" pg_restore -U ghostfolio -d ghostfolio --no-owner --no-acl --exit-on-error < "$PROD_DUMP"
  python3 "$HERE/reset-staging-token.py" "$STAGING_SECRET_FILE" "$HERE/secrets/staging-access-token.txt" "$STAGING_DB_CONTAINER"
  report running 'Staging clone restored; separate staging login token installed'
else
  step=4; stage=restore; report running 'Staging database refresh skipped'
fi

step=5; stage=network; report running 'Ensuring isolated staging-only egress network'
if ! docker network inspect ghostfolio-staging-egress >/dev/null 2>&1; then
  docker network create ghostfolio-staging-egress >/dev/null
fi
[[ "$(docker network inspect ghostfolio-staging-egress --format '{{.Internal}}')" == false ]]

step=6; stage=deploy; report running 'Deploying ONLY staging Redis and Ghostfolio'
cd "$HERE"
docker compose --project-name ghostfolio-staging -f compose.staging.yaml config --quiet
docker compose --project-name ghostfolio-staging -f compose.staging.yaml up -d --no-deps redis
# Recreate staging app after DB refresh so migrations and seed run.
if (( REFRESH )); then
  docker compose --project-name ghostfolio-staging -f compose.staging.yaml up -d --no-deps --force-recreate ghostfolio
else
  docker compose --project-name ghostfolio-staging -f compose.staging.yaml up -d --no-deps ghostfolio
fi

step=7; stage=healthcheck; report running 'Checking local staging HTTP response'
OK=0
for i in $(seq 1 36); do
  HTTP="$(curl -sS -o /dev/null -w '%{http_code}' --connect-timeout 2 --max-time 6 http://127.0.0.1:3334/ || true)"
  if [[ "$HTTP" =~ ^(200|301|302|303|307|308|401|403)$ ]]; then OK=1; break; fi
  sleep 5
done
(( OK )) || { echo 'Staging HTTP health check failed'; docker logs --tail 40 ghostfolio-staging-ghostfolio-1 || true; false; }
step=8; stage=verification; report running "HTTP response $HTTP; checking app and Redis containers"
docker compose --project-name ghostfolio-staging -f compose.staging.yaml ps
step=9; stage=completed; report success "Staging deployed. Image=$DIGEST; HTTP=$HTTP"
printf '%s\n' "$DIGEST" > "$STATE/last-image.txt"
