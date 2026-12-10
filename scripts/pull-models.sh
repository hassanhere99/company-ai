#!/usr/bin/env bash
# Pull the local models into the compose "ollama" container. Safe to re-run.
# qwen2.5:7b is ~4.7 GB; on a laptop without a GPU it works but answers slowly.
set -euo pipefail

COMPOSE_FILE="$(cd "$(dirname "$0")/.." && pwd)/infra/docker-compose.yml"
MODELS=(qwen2.5:1.5b qwen2.5:7b nomic-embed-text)

for model in "${MODELS[@]}"; do
  echo "==> pulling $model"
  docker compose -f "$COMPOSE_FILE" exec ollama ollama pull "$model"
done
echo "done."
