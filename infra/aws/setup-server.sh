#!/usr/bin/env bash
# One-time setup of a fresh Ubuntu 24.04 EC2 for the CrossCoin API.
# Run it as the normal login user (ubuntu), NOT as root:
#   scp -r infra/aws ubuntu@<ELASTIC_IP>:~/crosscoin-aws
#   ssh ubuntu@<ELASTIC_IP> 'bash ~/crosscoin-aws/setup-server.sh'
# Safe to run again: every step checks what is already there.
set -euo pipefail

APP_ROOT=/srv/crosscoin
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ME="$(id -un)"
if [ "$ME" = root ]; then echo "Run as the normal login user (e.g. ubuntu), not root." >&2; exit 1; fi

echo "==> System packages"
sudo apt-get update -y
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y \
  curl ca-certificates git build-essential rsync unzip nginx redis-server mysql-client certbot python3-certbot-nginx

echo "==> Node.js 24"
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 24 ]; then
  curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi
node -v

echo "==> PM2"
command -v pm2 >/dev/null || sudo npm install -g pm2
pm2 ping >/dev/null
pm2 describe pm2-logrotate >/dev/null 2>&1 || pm2 install pm2-logrotate
pm2 set pm2-logrotate:max_size 50M >/dev/null
pm2 set pm2-logrotate:retain 14 >/dev/null
# Start PM2 (and the app) again after a reboot.
sudo env PATH="$PATH:/usr/bin" "$(command -v pm2)" startup systemd -u "$ME" --hp "$HOME" >/dev/null

echo "==> Folders under $APP_ROOT"
sudo mkdir -p "$APP_ROOT/releases" "$APP_ROOT/shared/uploads" "$APP_ROOT/shared/logs" "$APP_ROOT/incoming"
sudo chown -R "$ME:$ME" "$APP_ROOT"
cp "$HERE/deploy.sh" "$HERE/rollback.sh" "$APP_ROOT/" && chmod +x "$APP_ROOT/deploy.sh" "$APP_ROOT/rollback.sh"
cp "$HERE/ecosystem.config.js" "$APP_ROOT/ecosystem.config.js"
if [ ! -f "$APP_ROOT/shared/.env" ]; then
  install -m 600 /dev/null "$APP_ROOT/shared/.env"
  NEED_ENV=1
fi

echo "==> Redis (localhost only, with a password)"
REDIS_CONF=/etc/redis/redis.conf
if ! sudo grep -qE '^requirepass ' "$REDIS_CONF"; then
  REDIS_PASS="$(openssl rand -hex 24)"
  echo "requirepass $REDIS_PASS" | sudo tee -a "$REDIS_CONF" >/dev/null
  NEW_REDIS_PASS="$REDIS_PASS"
fi
sudo sed -i -E 's/^bind .*/bind 127.0.0.1 -::1/' "$REDIS_CONF"
sudo systemctl enable --now redis-server >/dev/null
sudo systemctl restart redis-server

echo "==> Nginx"
sudo cp "$HERE/nginx-crosscoin.conf" /etc/nginx/sites-available/crosscoin
sudo ln -sfn /etc/nginx/sites-available/crosscoin /etc/nginx/sites-enabled/crosscoin
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t
sudo systemctl enable --now nginx >/dev/null
sudo systemctl reload nginx

echo
echo "================ Server is ready ================"
if [ -n "${NEW_REDIS_PASS:-}" ]; then
  echo "New Redis password (put it in $APP_ROOT/shared/.env):"
  echo "  REDIS_HOST=127.0.0.1"
  echo "  REDIS_PORT=6379"
  echo "  REDIS_PASSWORD=$NEW_REDIS_PASS"
  echo "  REDIS_URL=redis://:$NEW_REDIS_PASS@127.0.0.1:6379/0"
fi
if [ -n "${NEED_ENV:-}" ]; then
  echo "NEXT: fill $APP_ROOT/shared/.env with the live settings from cPanel"
  echo "      (see docs/runbooks/07-aws-migration.md, section 3)."
fi
echo "Then add the GitHub secrets and run the 'Deploy backend to AWS' workflow."
