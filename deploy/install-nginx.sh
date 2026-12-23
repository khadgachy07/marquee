#!/usr/bin/env bash
# Install Marquee on Ubuntu with the system nginx (no Docker).
#   sudo ./deploy/install-nginx.sh                      # Jellyfin on this machine, port 8099
#   sudo JELLYFIN_URL=http://10.0.0.5:8096 PORT=80 ./deploy/install-nginx.sh
set -euo pipefail

JELLYFIN_URL="${JELLYFIN_URL:-http://127.0.0.1:8096}"
JELLYFIN_URL="${JELLYFIN_URL%/}"
PORT="${PORT:-8099}"
DEST="${DEST:-/var/www/marquee}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"

if [[ $EUID -ne 0 ]]; then echo "Run with sudo." >&2; exit 1; fi

if ! command -v nginx >/dev/null; then
  apt-get update && apt-get install -y nginx
fi

mkdir -p "$DEST"
cp -r "$HERE/web/." "$DEST/"
cat > "$DEST/config.js" <<EOF
window.MARQUEE_CONFIG = { serverUrl: '/jellyfin' };
EOF

sed -e "s#\${JELLYFIN_URL}#${JELLYFIN_URL}#g" \
    -e "s#listen 80;#listen ${PORT};#" \
    -e "s#root /usr/share/nginx/html;#root ${DEST};#" \
    "$HERE/nginx/default.conf.template" > /etc/nginx/sites-available/marquee

ln -sf /etc/nginx/sites-available/marquee /etc/nginx/sites-enabled/marquee
nginx -t
systemctl reload nginx

IP="$(hostname -I | awk '{print $1}')"
echo
echo "Marquee is up:  http://${IP}:${PORT}"
echo "Proxying Jellyfin at ${JELLYFIN_URL}"
