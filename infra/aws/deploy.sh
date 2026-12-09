#!/usr/bin/env bash
# Runs ON the EC2, called by .github/workflows/backend-deploy-aws.yml:
#   deploy.sh <git-sha> <path-to-backend-tarball>
# 1. Unpack the new code into releases/<time>-<sha>
# 2. Link the shared .env, uploads and logs into it
# 3. Install dependencies (reused from the last release when the lockfile is unchanged)
# 4. Point "current" at it and restart PM2
# 5. Wait for /api/health; if it never comes up, switch back to the old release
set -euo pipefail

SHA="${1:?usage: deploy.sh <sha> <tarball>}"
TARBALL="${2:?usage: deploy.sh <sha> <tarball>}"
APP_ROOT="${APP_ROOT:-/srv/crosscoin}"
SHARED="$APP_ROOT/shared"
KEEP_RELEASES="${KEEP_RELEASES:-5}"
REL="$APP_ROOT/releases/$(date -u +%Y%m%d%H%M%S)-${SHA:0:7}"
PREV="$(readlink -f "$APP_ROOT/current" 2>/dev/null || true)"

log() { echo "[deploy $(date -u +%H:%M:%S)] $*"; }

if ! grep -q '^JWT_SECRET=.' "$SHARED/.env" 2>/dev/null; then
  log "ERROR: $SHARED/.env is missing or has no JWT_SECRET. Fill it before deploying."; exit 1
fi
PORT="$(grep -E '^PORT=' "$SHARED/.env" | tail -1 | cut -d= -f2 | tr -d '"'"'"' \r')"
PORT="${PORT:-5000}"

log "Unpacking $SHA into $REL"
mkdir -p "$REL"
tar -xzf "$TARBALL" -C "$REL"
rm -f "$TARBALL"

# Shared, never-replaced data. uploads/ and logs/ are linked even though
# UPLOAD_PATH should point at $SHARED/uploads, so nothing is ever written
# into a release folder that gets deleted later.
ln -sfn "$SHARED/.env" "$REL/.env"
rm -rf "$REL/uploads" "$REL/logs"
ln -sfn "$SHARED/uploads" "$REL/uploads"
ln -sfn "$SHARED/logs" "$REL/logs"

if [ -n "$PREV" ] && [ -d "$PREV/node_modules" ] && cmp -s "$PREV/package-lock.json" "$REL/package-lock.json"; then
  log "Dependencies unchanged: reusing node_modules from $(basename "$PREV")"
  cp -al "$PREV/node_modules" "$REL/node_modules"
else
  log "Installing dependencies (npm ci)"
  (cd "$REL" && npm ci --omit=dev --no-audit --no-fund)
fi

switch_to() {
  ln -sfn "$1" "$APP_ROOT/current.tmp"
  mv -Tf "$APP_ROOT/current.tmp" "$APP_ROOT/current"
  pm2 startOrRestart "$APP_ROOT/ecosystem.config.js" --update-env >/dev/null
}

# healthy [sha]: /api/health answers 200 and, when a sha is given, reports that
# build. The sha check makes sure the answer comes from the NEW process, not
# an old one that is still holding the port.
healthy() {
  local want="${1:+\"sha\":\"${1:0:8}\"}" body
  for _ in $(seq 1 45); do
    if body="$(curl -fsS --max-time 5 "http://127.0.0.1:$PORT/api/health" 2>/dev/null)"; then
      if [ -z "$want" ] || [[ "$body" == *"$want"* ]]; then return 0; fi
    fi
    sleep 2
  done
  return 1
}

# The build the new release reports (written by the workflow).
NEW_SHA="$(grep -o '"sha":"[0-9a-f]*"' "$REL/BUILD_INFO.json" 2>/dev/null | cut -d'"' -f4 || true)"

log "Switching to new release and restarting"
switch_to "$REL"

if healthy "$NEW_SHA"; then
  pm2 save >/dev/null
  log "Healthy: $(curl -fsS "http://127.0.0.1:$PORT/api/health" | head -c 300)"
else
  log "ERROR: new release (build ${NEW_SHA:-?}) did not pass /api/health within 90 s"
  pm2 logs crosscoin-api --lines 60 --nostream || true
  if [ -n "$PREV" ] && [ -d "$PREV" ]; then
    log "Rolling back to $(basename "$PREV")"
    switch_to "$PREV"
    if healthy; then log "Rollback is healthy"; else log "Rollback is ALSO unhealthy: check the database / .env"; fi
    pm2 save >/dev/null
  fi
  rm -rf "$REL"
  exit 1
fi

log "Removing old releases (keeping $KEEP_RELEASES)"
CUR="$(readlink -f "$APP_ROOT/current")"
ls -1dt "$APP_ROOT"/releases/*/ 2>/dev/null | sed 's:/$::' | tail -n +"$((KEEP_RELEASES + 1))" | while read -r old; do
  [ "$old" = "$CUR" ] || rm -rf "$old"
done
log "Done: $SHA is live"
