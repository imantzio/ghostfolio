#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
if [[ -f "$HERE/production-paths.env" ]]; then
  # Root-protected explicit paths support installation outside the Compose tree.
  source "$HERE/production-paths.env"
else
  ROOT="$(cd "$HERE/../.." && pwd)"
  source "$HERE/deploy.env"
fi
: "${ROOT:?}" "${BACKUP_DIR:?}" "${SOURCE_DIR:?}" "${STAGING_DB_CONTAINER:?}"
STATE="${PRODUCTION_STATE_DIR:-$HERE/state/production}"
COMPOSE=(docker compose --env-file .env.pi --env-file config/releases.env -f compose.pi.yaml)
PROD_CONTAINER=smart-house-pi-ghostfolio
PROD_DB=smart-house-pi-postgres
STAGING_DB=ghostfolio-staging-postgres
fail() { echo "ERROR: $*" >&2; exit 1; }
need() { command -v "$1" >/dev/null || fail "Missing $1"; }
lock_production() {
  mkdir -p "$STATE" "$BACKUP_DIR"
  chmod 700 "$STATE" "$BACKUP_DIR"
  exec 9>"$STATE/.production.lock"; flock -n 9 || fail 'Another production operation holds the lock'; }
image_of() { docker inspect "$PROD_CONTAINER" --format '{{.Config.Image}}'; }
health_of() { docker inspect "$PROD_CONTAINER" --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}'; }
# Use existing container's effective environment for the one-off Prisma runner. This is a private ephemeral file.
write_current_app_env() {
  local file="$1"
  docker inspect "$PROD_CONTAINER" --format '{{json .Config.Env}}' | python3 -c '
import json,sys
for item in json.load(sys.stdin):
 if "\n" in item or "\r" in item: raise SystemExit("Multiline env unsupported")
 print(item)
' > "$file"
  chmod 600 "$file"
}
# Network must be shared between existing production app and postgres.
production_network() {
  python3 - "$PROD_CONTAINER" "$PROD_DB" <<'PY'
import json,subprocess,sys
x=json.loads(subprocess.check_output(['docker','inspect',*sys.argv[1:]],text=True))
a=set(x[0]['NetworkSettings']['Networks'])
b=set(x[1]['NetworkSettings']['Networks'])
shared=a&b
if len(shared)!=1: raise SystemExit('Expected exactly one shared production app/postgres network')
print(next(iter(shared)))
PY
}
# Verify dump by FULL restore on isolated staging PostgreSQL. Do not touch staging's regular database.
verify_dump_on_staging() {
  local dump="$1" db="ghostfolio_release_verify_$$" result=0
  [[ "$STAGING_DB" == ghostfolio-staging-postgres ]] || fail 'Unexpected staging DB container'
  if docker exec "$STAGING_DB" psql -U ghostfolio -d postgres -Atqc "SELECT 1 FROM pg_database WHERE datname='$db'" | grep -qx 1; then
    fail 'Verification DB collision'
  fi
  docker exec "$STAGING_DB" createdb -U ghostfolio "$db"
  docker exec -i "$STAGING_DB" pg_restore -U ghostfolio -d "$db" --no-owner --no-acl --exit-on-error < "$dump" || result=$?
  if (( result == 0 )); then
    docker exec "$STAGING_DB" psql -U ghostfolio -d "$db" -Atqc 'SELECT COUNT(*) FROM "User"' >/dev/null || result=$?
  fi
  docker exec "$STAGING_DB" dropdb -U ghostfolio --if-exists "$db" || fail "Verification DB cleanup failed: $db"
  (( result == 0 )) || fail 'Full restore verification FAILED'
}
# Atomically replace one variable, preserving all other release definitions and a persistent old copy.
set_release_image() {
  local desired="$1" backup="$2"
  python3 - "$ROOT/config/releases.env" "$desired" "$backup" <<'PY'
from pathlib import Path
import os,sys,tempfile
path=Path(sys.argv[1]); new=sys.argv[2]; save=Path(sys.argv[3]); src=path.read_bytes()
lines=src.decode().splitlines(keepends=True)
assert sum(line.startswith('GHOSTFOLIO_IMAGE=') for line in lines)==1
if not save.exists():
 with save.open('xb') as f:
  os.fchmod(f.fileno(),0o600);f.write(src);f.flush();os.fsync(f.fileno())
else:
 assert save.read_bytes()==src, 'Previous release snapshot differs'
lines=[f'GHOSTFOLIO_IMAGE={new}\n' if line.startswith('GHOSTFOLIO_IMAGE=') else line for line in lines]
fd,tmp=tempfile.mkstemp(prefix='.releases-',dir=path.parent)
try:
 os.fchmod(fd,path.stat().st_mode & 0o777)
 with os.fdopen(fd,'w') as f:
  f.writelines(lines);f.flush();os.fsync(f.fileno())
 os.replace(tmp,path)
except BaseException:
 try: os.unlink(tmp)
 except FileNotFoundError: pass
 raise
PY
}
wait_healthy() {
  for ((i=1;i<=40;i++)); do
    [[ "$(health_of)" == healthy ]] && return 0
    sleep 5
  done
  return 1
}
