#!/usr/bin/env bash
set -euo pipefail

WORKER_DIR="/opt/shipping-worker"
DB_PATH="${WORKER_DIR}/data/shipping-worker.db"
BACKUP_DIR="${WORKER_DIR}/backups"
DATE_ID="$(date -u +%Y%m%d_%H%M%S)"
BACKUP_FILE="${BACKUP_DIR}/shipping-worker-${DATE_ID}.db"

mkdir -p "${BACKUP_DIR}"

if command -v sqlite3 >/dev/null 2>&1; then
  sqlite3 "${DB_PATH}" ".backup '${BACKUP_FILE}'"
else
  cp "${DB_PATH}" "${BACKUP_FILE}"
fi

find "${BACKUP_DIR}" -type f -name "shipping-worker-*.db" -mtime +14 -delete
echo "Backup written: ${BACKUP_FILE}"
