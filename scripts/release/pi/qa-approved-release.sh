#!/bin/sh
set -eu
[ "$#" -eq 1 ] || exit 64
case "$1" in
  state) exec /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin HOME=/root /usr/bin/python3 -I -B /opt/ghostfolio-qa-release/qa-backend.py --state ;;
  deploy) exec /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin HOME=/root /usr/bin/python3 -I -B /opt/ghostfolio-qa-release/qa-backend.py --deploy ;;
  *) exit 64 ;;
esac
