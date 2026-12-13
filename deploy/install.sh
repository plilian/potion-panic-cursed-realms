#!/usr/bin/env bash
# Installs Potion Panic on a Linux server (Ubuntu or Debian) behind HTTPS on your own domain.
#
#   sudo bash deploy/install.sh game.example.com
#
# Run it from the project folder (for example /opt/potion-panic). It is safe to run again.
# What it does:
#   1. installs Node.js 22 if it is missing or too old
#   2. installs the game's packages
#   3. asks once for the Sepolia attestor key and keeps it in /etc/potion-panic.env (readable by root only)
#   4. runs the game as a system service on 127.0.0.1 (starts on boot, restarts if it stops)
#   5. puts it on https://<your domain>: through nginx if this server already uses nginx, otherwise through Caddy.
#      The HTTPS certificate is issued as soon as the domain's DNS points at this server.
set -euo pipefail

DOMAIN="${1:-}"
if [ -z "$DOMAIN" ]; then echo "Usage: sudo bash deploy/install.sh your.domain.com"; exit 1; fi
if ! [[ "$DOMAIN" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]]; then echo "That does not look like a domain name: $DOMAIN"; exit 1; fi
if [ "$(id -u)" -ne 0 ]; then echo "Please run it with sudo."; exit 1; fi
if ! command -v apt-get >/dev/null; then echo "This script supports Ubuntu and Debian (apt). See docs/DEPLOY.md for other systems."; exit 1; fi

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SERVICE=potion-panic
APP_USER=potionpanic
ENV_FILE=/etc/potion-panic.env
say() { printf '\n\033[1;33m%s\033[0m\n' "$*"; }

case "$APP_DIR" in
  /root/*|/home/*) say "Note: the game runs as its own user and cannot read files under $APP_DIR."
    echo "Move the folder first, then run the script from there:  sudo mv \"$APP_DIR\" /opt/potion-panic && cd /opt/potion-panic"
    exit 1 ;;
esac

command -v curl >/dev/null || { apt-get update -y; apt-get install -y curl; }

# ---------------------------------------------------------------- Node.js --
# The service runs as its own user, which cannot start a Node.js kept under /root or /home (nvm, for example):
# such a node is ignored here and Node.js 22 is installed system-wide instead.
node_major() { local v; v=$("$1" -v 2>/dev/null || true); v=${v#v}; v=${v%%.*}; if [[ "$v" =~ ^[0-9]+$ ]]; then echo "$v"; else echo 0; fi; }
NODE_BIN=""
if command -v node >/dev/null; then NODE_BIN="$(readlink -f "$(command -v node)")"; fi
case "$NODE_BIN" in
  /root/*|/home/*) echo "Not using $NODE_BIN: the game's service user cannot run it."; NODE_BIN="" ;;
esac
if [ -n "$NODE_BIN" ] && [ "$(node_major "$NODE_BIN")" -lt 20 ]; then NODE_BIN=""; fi
if [ -z "$NODE_BIN" ] && [ -x /usr/bin/node ] && [ "$(node_major /usr/bin/node)" -ge 20 ]; then NODE_BIN=/usr/bin/node; fi
if [ -z "$NODE_BIN" ]; then
  say "Installing Node.js 22"
  apt-get update -y
  apt-get install -y ca-certificates curl gnupg
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
  NODE_BIN=/usr/bin/node
fi
export PATH="$(dirname "$NODE_BIN"):$PATH"
echo "Node.js $("$NODE_BIN" -v) at $NODE_BIN"

# ---------------------------------------------------------------- packages --
say "Installing the game's packages"
cd "$APP_DIR"
npm ci --omit=dev --no-audit --no-fund

id "$APP_USER" >/dev/null 2>&1 || useradd --system --home "$APP_DIR" --shell /usr/sbin/nologin "$APP_USER"
mkdir -p "$APP_DIR/data"
chown -R "$APP_USER:$APP_USER" "$APP_DIR/data"

# ---------------------------------------------------------------- settings --
PORT=8080
if [ -f "$ENV_FILE" ]; then
  PORT=$(grep -E '^PORT=' "$ENV_FILE" | cut -d= -f2 || echo 8080)
  # the wallet sign-in names (and only accepts) this domain
  if grep -q '^PUBLIC_HOST=' "$ENV_FILE"; then sed -i "s|^PUBLIC_HOST=.*|PUBLIC_HOST=$DOMAIN|" "$ENV_FILE"
  else echo "PUBLIC_HOST=$DOMAIN" >> "$ENV_FILE"; fi
else
  while ss -ltn "( sport = :$PORT )" | grep -q LISTEN; do PORT=$((PORT + 1)); done
  say "Sepolia attestor key"
  echo "Paste ATTESTOR_PRIVATE_KEY from contracts/.env on your PC (a testnet key; it is not shown while you type)."
  read -rs -p "ATTESTOR_PRIVATE_KEY: " KEY; echo
  if ! [[ "$KEY" =~ ^0x[0-9a-fA-F]{64}$ ]]; then echo "That does not look like a key (0x followed by 64 hex characters). Run the script again."; exit 1; fi
  read -r -p "Private Sepolia RPC URL (optional, press Enter to use the public one): " RPC
  umask 077
  {
    echo "ATTESTOR_PRIVATE_KEY=$KEY"
    [ -n "$RPC" ] && echo "SEPOLIA_RPC_URL=$RPC"
    echo "PORT=$PORT"
    echo "HOST=127.0.0.1"
    echo "TRUST_PROXY=1"
    echo "PUBLIC_HOST=$DOMAIN"
    echo "NODE_ENV=production"
  } > "$ENV_FILE"
  umask 022
  unset KEY RPC
fi
chmod 600 "$ENV_FILE"

# ---------------------------------------------------------------- service --
say "Starting the game service"
cat > /etc/systemd/system/$SERVICE.service <<EOF
[Unit]
Description=Potion Panic: Cursed Realms game server
After=network-online.target
Wants=network-online.target

[Service]
User=$APP_USER
WorkingDirectory=$APP_DIR
EnvironmentFile=$ENV_FILE
ExecStart=$NODE_BIN server/server.cjs
Restart=always
RestartSec=3
NoNewPrivileges=true
ProtectSystem=full
ProtectHome=true
ReadWritePaths=$APP_DIR/data
Environment=HOME=$APP_DIR/data

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now $SERVICE
systemctl restart $SERVICE
for i in $(seq 1 20); do curl -fs "http://127.0.0.1:$PORT/api/chain/config" >/dev/null && break; sleep 1; done
# a service that keeps crashing would otherwise only show up later as a proxy error page
if ! systemctl is-active --quiet $SERVICE || ! curl -fs "http://127.0.0.1:$PORT/health" >/dev/null; then
  say "The game service did not start. Its last log lines:"
  journalctl -u $SERVICE -n 30 --no-pager || true
  exit 1
fi
CHAIN=$(curl -fs "http://127.0.0.1:$PORT/api/chain/config" || echo '{}')
echo "Game server on 127.0.0.1:$PORT  chain: $CHAIN" | cut -c1-160

# ---------------------------------------------------------------- HTTPS --
if command -v nginx >/dev/null && systemctl is-active --quiet nginx; then
  say "nginx is running here: adding $DOMAIN to it"
  SITE=/etc/nginx/sites-available/$DOMAIN
  cat > "$SITE" <<EOF
server {
    listen 80;
    listen [::]:80;
    server_name $DOMAIN;
    client_max_body_size 1m;
    add_header Strict-Transport-Security "max-age=31536000" always;
    location / {
        proxy_pass http://127.0.0.1:$PORT;
        proxy_http_version 1.1;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
EOF
  ln -sf "$SITE" /etc/nginx/sites-enabled/$DOMAIN
  nginx -t && systemctl reload nginx
  command -v certbot >/dev/null || apt-get install -y certbot python3-certbot-nginx
  if certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos --register-unsafely-without-email --redirect; then
    say "Done: https://$DOMAIN"
  else
    say "The game is set up, but the HTTPS certificate needs the DNS first."
    echo "Point $DOMAIN (an A record) at this server's IP, wait a few minutes, then run:"
    echo "  sudo certbot --nginx -d $DOMAIN --redirect"
  fi
elif command -v apache2 >/dev/null && systemctl is-active --quiet apache2; then
  say "Apache is running on this server. Add this site to it (proxy and WebSocket modules on):"
  echo "  ProxyPreserveHost On"
  echo "  ProxyPass /ws ws://127.0.0.1:$PORT/ws"
  echo "  ProxyPass / http://127.0.0.1:$PORT/"
  echo "  ProxyPassReverse / http://127.0.0.1:$PORT/"
else
  if ! command -v caddy >/dev/null; then
    say "Installing Caddy (web server with automatic HTTPS)"
    apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl gnupg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
    apt-get update -y
    apt-get install -y caddy
  fi
  mkdir -p /etc/caddy/sites
  grep -q 'import sites/\*' /etc/caddy/Caddyfile 2>/dev/null || {
    # a fresh Caddy install serves a placeholder page: replace it, keep any real config
    if grep -q 'root \* /usr/share/caddy' /etc/caddy/Caddyfile 2>/dev/null; then echo 'import sites/*' > /etc/caddy/Caddyfile
    else echo 'import sites/*' >> /etc/caddy/Caddyfile; fi
  }
  cat > /etc/caddy/sites/potion-panic.caddy <<EOF
$DOMAIN {
    encode gzip
    header Strict-Transport-Security "max-age=31536000"
    reverse_proxy 127.0.0.1:$PORT
}
EOF
  caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null
  systemctl enable --now caddy
  systemctl reload caddy
  say "Done. Caddy serves https://$DOMAIN"
  echo "Point $DOMAIN (an A record) at this server's IP. Caddy gets the HTTPS certificate by itself once the DNS works."
fi

if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null; echo "Firewall: ports 80 and 443 opened."; fi

say "Useful commands"
echo "  Status:    systemctl status $SERVICE"
echo "  Logs:      journalctl -u $SERVICE -f"
echo "  Update:    sudo bash $APP_DIR/deploy/update.sh"
echo "  This server's IP for the DNS A record: $(curl -fs4 https://api.ipify.org || hostname -I | cut -d' ' -f1)"
