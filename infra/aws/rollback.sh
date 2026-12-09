#!/usr/bin/env bash
# Manual rollback ON the EC2: switch back to the previous release.
#   /srv/crosscoin/rollback.sh            -> the release before the current one
#   /srv/crosscoin/rollback.sh <folder>   -> a specific folder in releases/
set -euo pipefail
APP_ROOT="${APP_ROOT:-/srv/crosscoin}"
CUR="$(readlink -f "$APP_ROOT/current")"
if [ -n "${1:-}" ]; then
  TARGET="$APP_ROOT/releases/$1"
else
  TARGET="$(ls -1dt "$APP_ROOT"/releases/*/ | sed 's:/$::' | grep -vx "$CUR" | head -1)"
fi
[ -d "$TARGET" ] || { echo "No such release: $TARGET" >&2; ls -1t "$APP_ROOT/releases"; exit 1; }
echo "Switching $(basename "$CUR") -> $(basename "$TARGET")"
ln -sfn "$TARGET" "$APP_ROOT/current.tmp" && mv -Tf "$APP_ROOT/current.tmp" "$APP_ROOT/current"
pm2 startOrRestart "$APP_ROOT/ecosystem.config.js" --update-env && pm2 save
