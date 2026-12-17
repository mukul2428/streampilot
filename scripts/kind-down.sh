#!/usr/bin/env bash
# Delete the local kind cluster. The docker compose infrastructure and its data stay.
set -euo pipefail
kind delete cluster --name streampilot
