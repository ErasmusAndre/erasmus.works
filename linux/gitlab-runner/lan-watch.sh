#!/usr/bin/env bash
# Runs the laptop runner only on the home LAN, where GitLab's SSH service (gitlab-ssh.homelab,
# 192.168.20.243) answers. The gitlab-runner-lan systemd user timer calls it every 30s.
# Touch linux/gitlab-runner/paused to keep the runner stopped.
set -euo pipefail
cd "$(dirname "$0")"
on_lan() { timeout 3 bash -c '</dev/tcp/192.168.20.243/22' 2>/dev/null; }
running() { [ "$(docker inspect -f '{{.State.Running}}' gitlab-runner-laptop 2>/dev/null)" = true ]; }
if [ ! -e paused ] && on_lan; then
  running || { echo "On the LAN: starting the runner."; docker compose up -d --quiet-pull; }
else
  ! running || { echo "Off the LAN or paused: stopping the runner."; docker compose stop; }
fi
