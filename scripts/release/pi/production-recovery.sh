#!/usr/bin/env bash
set -Eeuo pipefail
HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/production-common.sh"
need docker; need python3; need flock
[[ $# -ge 1 ]] || fail 'Usage: production-recovery.sh <recovery-record-directory-name> [--dry-run|--apply]'
ID="$1"; MODE="${2:---dry-run}"
[[ "$ID" =~ ^[0-9]{8}T[0-9]{6}Z-[0-9]+$ ]] || fail 'Invalid recovery record id'
[[ "$MODE" == --dry-run || "$MODE" == --apply ]] || fail 'Unknown mode'
RUN="$STATE/$ID"
[[ -d "$RUN" && ! -L "$RUN" ]] || fail 'Recovery record not found'
DUMP="$(cat "$RUN/production-backup-path.txt")"
OLD_IMAGE="$(cat "$RUN/previous-image.txt")"
CANDIDATE="$(cat "$RUN/candidate-image.txt")"
[[ "$DUMP" == "$BACKUP_DIR/production-before-$ID.dump" ]] || fail 'Unexpected dump path'
[[ -s "$DUMP" && -f "$RUN/release-before.env" ]] || fail 'Missing backup/release snapshot'
[[ "$OLD_IMAGE" =~ ^ghcr\.io/imantzio/ghostfolio(:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?@sha256:[0-9a-f]{64}$ ]] || fail 'Unexpected old image pin'
[[ "$(docker image inspect "$OLD_IMAGE" --format '{{.Architecture}}')" == arm64 ]] || fail 'Old image unavailable for arm64'
(cd "$ROOT" && "${COMPOSE[@]}" config --quiet)
echo "Recovery record: $ID"
echo "Rollback image: $OLD_IMAGE"
echo "Backup: $DUMP"
echo 'WARNING: restoring the DB DISCARDS any production DB changes after the backup.'
if [[ "$MODE" == --dry-run ]]; then
  echo 'RECOVERY DRY RUN: no writes/restarts. Operator must inspect recent production data before --apply.'
  exit 0
fi
fail 'Source-only kit: recovery apply remains blocked pending explicit bootstrap and rehearsal'
lock_production
[[ -t 0 ]] || fail 'Interactive terminal required'
read -r -p "Type RESTORE DATABASE $ID to authorize DATA LOSS: " CONFIRM
[[ "$CONFIRM" == "RESTORE DATABASE $ID" ]] || fail 'Not approved'
# First validate the TARGET dump without touching production. Then freeze app writes.
echo '[1/5] Verify TARGET backup through isolated full restore'
verify_dump_on_staging "$DUMP"
echo '[2/5] Stop ONLY Ghostfolio before rescue backup'
(cd "$ROOT" && "${COMPOSE[@]}" stop ghostfolio)
# The rescue dump must represent the LAST live production state with no app writes in flight.
RESCUE="$BACKUP_DIR/production-rescue-before-recovery-$ID-$(date -u +%Y%m%dT%H%M%SZ).dump"
[[ ! -e "$RESCUE" ]] || fail 'Rescue backup exists'
echo '[3/5] Rescue snapshot of stopped production database, with full restore check'
docker exec "$PROD_DB" pg_dump -U ghostfolio -d ghostfolio -Fc > "$RESCUE"
[[ -s "$RESCUE" ]] || fail 'Rescue snapshot failed; production remains stopped'
verify_dump_on_staging "$RESCUE"
echo '[4/5] Recreate production Ghostfolio database and restore selected backup'
# STOPPED app ensures no incoming writes; pg_restore --exit-on-error ensures fail-closed.
# This is intentionally destructive and is gated by explicit exact confirmation above.
docker exec "$PROD_DB" dropdb -U ghostfolio --if-exists --force ghostfolio
docker exec "$PROD_DB" createdb -U ghostfolio ghostfolio
docker exec -i "$PROD_DB" pg_restore -U ghostfolio -d ghostfolio --no-owner --no-acl --exit-on-error < "$DUMP" || fail "DB restore failed: do not restart app. Rescue snapshot: $RESCUE"
echo '[5/5] Restore old image and recreate ONLY Ghostfolio'
# Do NOT restore the entire old release file, as unrelated releases may have changed.
PREV_RELEASE="$RUN/release-before.env"
[[ "$(grep -c '^GHOSTFOLIO_IMAGE=' "$PREV_RELEASE")" == 1 ]] || fail 'Old release snapshot malformed'
[[ "$(sed -n 's/^GHOSTFOLIO_IMAGE=//p' "$PREV_RELEASE")" == "$OLD_IMAGE" ]] || fail 'Old image snapshot mismatch'
set_release_image "$OLD_IMAGE" "$RUN/release-before-recovery.env"
(cd "$ROOT" && "${COMPOSE[@]}" up -d --no-deps --force-recreate ghostfolio) || fail "Failed to restart. Rescue: $RESCUE"
wait_healthy || fail "Old app health check failed. Rescue: $RESCUE"
[[ "$(image_of)" == "$OLD_IMAGE" ]] || fail 'Running image mismatch'
printf '%s\n' 'recovered' > "$RUN/status.txt"
echo "RECOVERY SUCCESS. Rescue backup retained: $RESCUE"
