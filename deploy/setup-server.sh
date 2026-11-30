#!/usr/bin/env bash
# One-off (idempotent) server setup for Ubuntu 24.04. Run as root on the server:
#   PUBLIC_HOSTNAME=files.example.com bash setup-server.sh
# Expects filesync.service, filesync-backup.{service,timer} and Caddyfile next to this script.
# PUBLIC_HOSTNAME can also come from a .env file next to the script (see .env.example).
set -euo pipefail
cd "$(dirname "$0")"
[ -f .env ] && set -a && . ./.env && set +a
: "${PUBLIC_HOSTNAME:?Set PUBLIC_HOSTNAME (e.g. in .env)}"

export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q debian-keyring debian-archive-keyring apt-transport-https curl gnupg sqlite3 ufw rsync

# Caddy from its official repository.
if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -q
  apt-get install -y -q caddy
fi

# Service account and directories.
id filesync >/dev/null 2>&1 || useradd --system --home /var/lib/filesync --shell /usr/sbin/nologin filesync
install -d -o root -g root -m 755 /opt/filesync /opt/filesync/releases
install -d -o filesync -g filesync -m 750 /var/lib/filesync
install -d -o root -g filesync -m 750 /etc/filesync
if [ ! -f /etc/filesync/filesync.env ]; then
  install -o root -g filesync -m 640 /dev/null /etc/filesync/filesync.env
  echo "Created empty /etc/filesync/filesync.env: fill it in before starting the service."
fi

# Units and proxy config.
install -m 644 filesync.service filesync-backup.service filesync-backup.timer /etc/systemd/system/
sed "s/__PUBLIC_HOSTNAME__/${PUBLIC_HOSTNAME}/" Caddyfile > /etc/caddy/Caddyfile
chmod 644 /etc/caddy/Caddyfile
systemctl daemon-reload
systemctl enable filesync.service filesync-backup.timer
systemctl restart filesync-backup.timer
systemctl reload caddy || systemctl restart caddy

# Firewall: SSH, HTTP (certificate challenges + redirect), HTTPS.
ufw allow OpenSSH
ufw allow 80/tcp
ufw allow 443/tcp
ufw --force enable

echo "Server setup done."
