#!/bin/sh
set -eu
case "${SSH_ORIGINAL_COMMAND-}" in
  ghostfolio-release-probe) exec sudo -n /usr/local/sbin/ghostfolio-approved-release probe ;;
  promote) exec sudo -n /usr/local/sbin/ghostfolio-approved-release promote ;;
  *) echo 'Unsupported release command' >&2; exit 64 ;;
esac
