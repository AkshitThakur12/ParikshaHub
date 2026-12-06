#!/usr/bin/env bash
set -euo pipefail

echo "[up.sh] Building and starting ParikshaHub stack..."
docker compose up -d --build
echo "[up.sh] Waiting for core-api health check..."
until curl -sf http://localhost:4001/health >/dev/null; do
  sleep 2
done
echo "[up.sh] Stack is UP!"
echo "  Frontend:        http://localhost:3000"
echo "  Core API:        http://localhost:4001"
echo "  Allocation Svc:  http://localhost:4002"
echo "  Exam Ops Svc:    http://localhost:4003"
echo "  Result Read Svc: http://localhost:4004"
echo "  Notify Svc:      http://localhost:4005"
echo "  Simulators:      http://localhost:4006"
echo "  MinIO Console:   http://localhost:9001 (minioadmin/minioadmin)"

