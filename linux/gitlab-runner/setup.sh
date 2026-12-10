#!/usr/bin/env bash
# One-time laptop setup (docs/gitlab.md, "Laptop runner"): writes config/config.toml with the
# runner token and installs the systemd user timer that starts the runner on the home LAN.
# Asks for the token, or reads RUNNER_TOKEN.
set -euo pipefail
cd "$(dirname "$0")"
dir=$PWD
if [ -n "${RUNNER_TOKEN:-}" ]; then token="$RUNNER_TOKEN"; else read -rsp "Runner authentication token (glrt-...): " token; echo; fi
[[ "$token" == glrt-* ]] || { echo "That isn't a runner authentication token (glrt-...)."; exit 1; }
mkdir -p config
( umask 077; sed "s|__TOKEN__|$token|" config.toml.template > config/config.toml )

units=~/.config/systemd/user
mkdir -p "$units"
cat > "$units/gitlab-runner-lan.service" <<UNIT
[Unit]
Description=Start or stop the laptop GitLab runner depending on the home LAN

[Service]
Type=oneshot
ExecStart=$dir/lan-watch.sh
UNIT
cat > "$units/gitlab-runner-lan.timer" <<'UNIT'
[Unit]
Description=Check every 30s whether the laptop GitLab runner should run

[Timer]
OnBootSec=30s
OnUnitActiveSec=30s
AccuracySec=5s

[Install]
WantedBy=timers.target
UNIT
systemctl --user daemon-reload
systemctl --user enable --now gitlab-runner-lan.timer
./lan-watch.sh
sleep 5
docker logs --tail 15 gitlab-runner-laptop 2>&1 || true
