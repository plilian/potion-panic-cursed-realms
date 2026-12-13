#!/usr/bin/env bash
# Pulls the latest code from GitHub and restarts the game.   sudo bash deploy/update.sh
set -euo pipefail
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$APP_DIR"
git config --global --add safe.directory "$APP_DIR" 2>/dev/null || true
git pull --ff-only
npm ci --omit=dev --no-audit --no-fund
chown -R potionpanic:potionpanic "$APP_DIR/data"
systemctl restart potion-panic
sleep 2
systemctl --no-pager --lines=5 status potion-panic
