#!/usr/bin/env bash
set -euo pipefail

WORKER_DIR="/opt/shipping-worker"
LOG_DIR="${WORKER_DIR}/logs"

mkdir -p "${LOG_DIR}"

if [ -f "${LOG_DIR}/cron.log" ]; then
  mv "${LOG_DIR}/cron.log" "${LOG_DIR}/cron-$(date -u +%Y%m%d_%H%M%S).log"
fi

find "${LOG_DIR}" -type f -name "cron-*.log" -mtime +14 -delete
echo "Log rotation done"
