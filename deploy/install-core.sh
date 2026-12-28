#!/usr/bin/env bash
# Noetrel Core Linux one-command installer (isolated from Noetrel / Sara).
# Installs into /opt/noetrel-core with systemd service on port 7880 and ~/.noetrel-core or /var/lib/noetrel-core.
set -euo pipefail
REPO="${NOETREL_CORE_REPO:-farena-ai/noetrel-core}"
DEST="${NOETREL_CORE_INSTALL_DIR:-/opt/noetrel-core}"
DATA="${NOETREL_CORE_DATA:-/var/lib/noetrel-core}"
PORT="${NOETREL_CORE_PORT:-7880}"

echo "==> Installing Noetrel Core (port $PORT, data $DATA)"
if ! command -v node >/dev/null 2>&1 || [ "$(node -v | cut -d. -f1 | tr -d v)" -lt 24 ]; then
  echo "Node.js 24+ is required. Install Node 24 LTS first (https://nodejs.org) and re-run." >&2
  exit 1
fi

mkdir -p "$DEST" "$DATA"
if [ -d "$DEST/.git" ]; then
  git -C "$DEST" pull --ff-only
else
  git clone --depth 1 "https://github.com/$REPO.git" "$DEST"
fi

cat >/usr/local/bin/noetrel-core <<EOF
#!/usr/bin/env bash
exec node "$DEST/clients/cli/core-cli.ts" "\$@"
EOF
chmod +x /usr/local/bin/noetrel-core
ln -sf /usr/local/bin/noetrel-core /usr/local/bin/ncore

if command -v systemctl >/dev/null 2>&1; then
  cat >/etc/systemd/system/noetrel-core.service <<EOF
[Unit]
Description=Noetrel Core Engineering & Business Agent Harness
After=network-online.target

[Service]
Type=simple
WorkingDirectory=$DEST
Environment=NOETREL_CORE_HOST=0.0.0.0
Environment=NOETREL_CORE_PORT=$PORT
Environment=NOETREL_CORE_DATA=$DATA
ExecStart=$(command -v node) $DEST/src/main.ts
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable --now noetrel-core.service
  echo "==> Noetrel Core service started on port $PORT (check token with: journalctl -u noetrel-core -n 40)"
else
  echo "==> Installed to $DEST. Start with: NOETREL_CORE_DATA=$DATA node $DEST/src/main.ts"
fi
