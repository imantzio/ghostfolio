#!/bin/sh
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
[ "$#" -eq 1 ] || exit 64
case "$1" in
  probe) exec /usr/bin/python3 -I -B /opt/ghostfolio-release/pi/approved-release.py --probe ;;
  promote) exec /usr/bin/python3 -I -B /opt/ghostfolio-release/pi/approved-release.py --apply ;;
  *) exit 64 ;;
esac
