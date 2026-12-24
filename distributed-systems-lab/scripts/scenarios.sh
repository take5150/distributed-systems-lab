#!/bin/sh
# 一時プロジェクト固有のネットワーク・ボリュームに限定して障害を注入する。
set -eu
project="dsl-test-$(date +%s)-$$"
dc() { docker compose -p "$project" -f compose.yaml -f tests/isolated.yaml "$@"; }
cleanup() { dc down --volumes --rmi local >/dev/null; }
trap cleanup EXIT
dc up --build -d --wait
dc exec -T api-gateway python scripts/seed.py
dc exec -T api-gateway python -m pytest -q tests
dc exec -T -e LAB_ISOLATED=1 api-gateway python -m pytest -q tests/scenarios.py
if [ "${WITH_BROWSER:-0}" = 1 ]; then
  LAB_ISOLATED=1 LAB_URL="http://$(dc port frontend 5173)" npm --prefix frontend run test:e2e -- --workers=1
fi
for service in inventory order billing file notification; do
  dc exec -T "$service-service" python tests/db_isolation.py
done
stage() { dc exec -T api-gateway python tests/process_lifecycle.py "$1"; }
stage before-stop
dc stop billing-service
stage worker-stopped
dc start billing-service
stage worker-resumed
dc stop inventory-service
stage inventory-stopped
dc start inventory-service
stage inventory-resumed
dc stop postgres
stage database-stopped
dc start postgres
dc up -d --wait
