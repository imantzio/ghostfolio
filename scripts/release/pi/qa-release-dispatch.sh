#!/bin/sh
set -eu
[ "$#" -eq 0 ] || exit 64
case "${SSH_ORIGINAL_COMMAND-}" in
  ghostfolio-qa-state) exec /usr/bin/sudo -n /usr/local/sbin/ghostfolio-qa-approved state ;;
  ghostfolio-qa-deploy) exec /usr/bin/sudo -n /usr/local/sbin/ghostfolio-qa-approved deploy ;;
  *) echo 'Unsupported QA command' >&2; exit 64 ;;
esac
