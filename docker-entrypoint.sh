#!/bin/sh
set -e

# Bind mounts criados automaticamente pelo Docker ficam como root:root —
# corrige a propriedade antes de derrubar privilégio para "node".
chown -R node:node /app/downloads /app/tables /app/logs 2>/dev/null || true

exec su-exec node "$@"
