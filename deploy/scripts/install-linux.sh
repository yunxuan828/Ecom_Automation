#!/usr/bin/env bash
set -euo pipefail

APP_DIR="/opt/shipping-worker"
SERVICE_SRC="${APP_DIR}/deploy/systemd/shipping-worker.service"
TIMER_SRC="${APP_DIR}/deploy/systemd/shipping-worker.timer"

if [ ! -f "${SERVICE_SRC}" ] || [ ! -f "${TIMER_SRC}" ]; then
  echo "Run this script from a complete /opt/shipping-worker checkout."
  exit 1
fi

sudo cp "${SERVICE_SRC}" /etc/systemd/system/
sudo cp "${TIMER_SRC}" /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now shipping-worker.timer

echo "Installed and started shipping-worker.timer"
systemctl list-timers shipping-worker.timer --no-pager
