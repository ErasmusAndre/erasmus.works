#!/usr/bin/env bash
# Runs the laptop runner only on the home LAN, where GitLab's SSH service (gitlab-ssh.homelab,
# 192.168.20.243) answers. The gitlab-runner-lan systemd user timer calls it every 30s.
# Touch linux/gitlab-runner/paused to stop it once its running jobs have finished.
set -euo pipefail
cd "$(dirname "$0")"
# Failed checks in a row before the runner stops, about 2 minutes: on bad Wi-Fi or the VPN a single
# check fails now and then, and stopping aborts every running job.
MAX_MISSES=4
on_lan() { timeout 3 bash -c '</dev/tcp/192.168.20.243/22' 2>/dev/null; }
running() { [ "$(docker inspect -f '{{.State.Running}}' gitlab-runner-laptop 2>/dev/null)" = true ]; }
if [ ! -e paused ] && on_lan; then
  rm -f .misses
  running || { echo "On the LAN: starting the runner."; rm -f .draining; docker compose up -d --quiet-pull; }
elif ! running; then
  rm -f .draining .misses
elif [ -e paused ]; then
  # SIGQUIT: no new jobs, and the runner exits once the running ones finish (restart "no" keeps it
  # down). Sent once; .draining remembers it.
  [ -e .draining ] || { echo "Paused: the runner finishes its jobs, then stops."; docker compose kill -s SIGQUIT; touch .draining; }
else
  # .misses counts the failed checks in a row.
  misses=$(($(cat .misses 2>/dev/null || echo 0) + 1))
  if [ "$misses" -lt "$MAX_MISSES" ]; then
    echo "LAN check failed ($misses of $MAX_MISSES): leaving the runner up."
    echo "$misses" >.misses
    exit 0
  fi
  rm -f .misses
  # Off the LAN: SIGTERM (compose.yml) aborts the running jobs and tells GitLab, so a lost agent run
  # starts again elsewhere at once.
  echo "Off the LAN: stopping the runner and aborting its jobs."
  docker compose stop
fi
