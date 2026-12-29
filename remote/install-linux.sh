#!/usr/bin/env bash
set -euo pipefail

HUB_HOST="${1:-${AGENT_CORD_HUB_HOST:-}}"
TOKEN="${2:-${AGENT_CORD_TOKEN:-}}"
HUB_PORT="${3:-4870}"
BIND="${AGENT_CORD_BIND:-0.0.0.0}"
PORT="${AGENT_CORD_PORT:-4871}"
DEFAULT_CWD="${AGENT_CORD_CWD:-$HOME}"
INSTALL_SYSTEMD="${INSTALL_SYSTEMD:-0}"

if [[ -z "$HUB_HOST" || -z "$TOKEN" ]]; then
  echo "Usage: $0 <HUB_HOST> <TOKEN> [HUB_PORT]"
  exit 1
fi

DIR="$HOME/.agent-cord"
mkdir -p "$DIR"
chmod 700 "$DIR"

curl -fsSL -H "Authorization: Bearer ${TOKEN}" \
  "http://${HUB_HOST}:${HUB_PORT}/setup/remote-node.mjs" \
  -o "${DIR}/remote-node.mjs"
chmod 700 "${DIR}/remote-node.mjs"

curl -fsSL -H "Authorization: Bearer ${TOKEN}" \
  "http://${HUB_HOST}:${HUB_PORT}/setup/supervisor.mjs" \
  -o "${DIR}/supervisor.mjs" || true
chmod 700 "${DIR}/supervisor.mjs" 2>/dev/null || true

cat > "${DIR}/node.env" <<EOF
AGENT_CORD_HUB_URL=http://${HUB_HOST}:${HUB_PORT}
AGENT_CORD_TOKEN=${TOKEN}
AGENT_CORD_BIND=${BIND}
AGENT_CORD_PORT=${PORT}
AGENT_CORD_CWD=${DEFAULT_CWD}
EOF
chmod 600 "${DIR}/node.env"

if [[ "$INSTALL_SYSTEMD" == "1" ]] && command -v systemctl >/dev/null 2>&1; then
  NODE_BIN="$(command -v node)"
  UNIT_DIR="$HOME/.config/systemd/user"
  mkdir -p "$UNIT_DIR"
  cat > "${UNIT_DIR}/agent-cord-node.service" <<EOF
[Unit]
Description=AgentCord Remote Codex Node
After=network-online.target

[Service]
Type=simple
EnvironmentFile=${DIR}/node.env
ExecStart=${NODE_BIN} ${DIR}/remote-node.mjs
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable --now agent-cord-node.service
  echo "[agent-cord] Installed & started systemd user service: agent-cord-node.service"
else
  set -a
  # shellcheck disable=SC1090
  source "${DIR}/node.env"
  set +a
  echo "[agent-cord] Starting AgentCord Remote Node on ws://${BIND}:${PORT}/ws ..."
  exec node "${DIR}/remote-node.mjs"
fi
