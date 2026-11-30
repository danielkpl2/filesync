#!/usr/bin/env bash
# Builds the dashboard and a self-contained linux-x64 backend locally, uploads it as a new release,
# switches /opt/filesync/current to it and restarts the service. Keeps the last 5 releases.
# Server settings (DEPLOY_HOST, PUBLIC_HOSTNAME) come from deploy/.env (gitignored; see deploy/.env.example)
# or the environment.
#   deploy/deploy.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
[ -f "$ROOT/deploy/.env" ] && set -a && . "$ROOT/deploy/.env" && set +a
HOST="${DEPLOY_HOST:?Set DEPLOY_HOST (e.g. in deploy/.env)}"
PUBLIC_URL="https://${PUBLIC_HOSTNAME:?Set PUBLIC_HOSTNAME (e.g. in deploy/.env)}"
RELEASE="$(date -u +%Y%m%d%H%M%S)"
OUT="$ROOT/backend/publish/linux-x64"

echo "==> Building dashboard"
(cd "$ROOT/backend/web" && npm ci --no-audit --no-fund >/dev/null && npm run build >/dev/null)

echo "==> Publishing backend (self-contained linux-x64)"
rm -rf "$OUT"
(cd "$ROOT/backend" && dotnet publish FileSync.Api -c Release -r linux-x64 --self-contained true -o "$OUT" -p:PublishSingleFile=false >/dev/null)
rm -f "$OUT"/.env "$OUT"/*.db

echo "==> Uploading release $RELEASE to $HOST"
rsync -az --delete "$OUT/" "$HOST:/opt/filesync/releases/$RELEASE/"

echo "==> Activating"
ssh "$HOST" bash -s -- "$RELEASE" <<'REMOTE'
set -euo pipefail
release="$1"
chmod +x "/opt/filesync/releases/$release/FileSync.Api"
ln -sfn "/opt/filesync/releases/$release" /opt/filesync/current
systemctl restart filesync
for i in $(seq 1 30); do
  curl -fsS http://127.0.0.1:5080/api/health >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS http://127.0.0.1:5080/api/health || { journalctl -u filesync -n 50 --no-pager; exit 1; }
echo
# Keep the 5 most recent releases.
ls -1dt /opt/filesync/releases/* | tail -n +6 | xargs -r rm -rf
REMOTE

echo "==> Checking $PUBLIC_URL"
curl -fsS "$PUBLIC_URL/api/health" && echo && echo "Deployed release $RELEASE"
