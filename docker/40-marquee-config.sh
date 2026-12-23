#!/bin/sh
# Writes the browser-side config from environment variables at container start.
set -e
JELLYFIN_URL="${JELLYFIN_URL%/}"
cat > /usr/share/nginx/html/config.js <<EOF
window.MARQUEE_CONFIG = {
  serverUrl: '${MARQUEE_SERVER_URL:-/jellyfin}',
};
EOF
echo "marquee: proxying /jellyfin/ -> ${JELLYFIN_URL}"
