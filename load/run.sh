#!/usr/bin/env bash
# Run a k6 script from this folder with the k6 Docker image (no local install needed).
#   ./load/run.sh home                 # 50 virtual users for 60 s
#   VUS=100 DURATION=120s ./load/run.sh home
# The summary is also written to load/results/<script>-<timestamp>.json.
set -euo pipefail
cd "$(dirname "$0")"

script="${1:?usage: load/run.sh <script name, e.g. home>}"
[ -f "$script.js" ] || { echo "No such script: load/$script.js" >&2; exit 2; }
mkdir -p results
summary="results/$script-$(date +%Y%m%d-%H%M%S).json"

# The demo viewer's token comes from the host: Keycloak writes the URL it was called on into
# the token's issuer, and the BFF only accepts http://localhost:8080 (local dev, password grant).
token="$(curl -sf "${KEYCLOAK_URL:-http://localhost:8080}/realms/streampilot/protocol/openid-connect/token" \
  -d grant_type=password -d client_id=streampilot-dev-cli -d username=viewer -d password=viewer \
  | sed -n 's/.*"access_token":"\([^"]*\)".*/\1/p')"
[ -n "$token" ] || { echo "Could not get a token from Keycloak: is 'pnpm infra:up' running?" >&2; exit 1; }

# Inside the container, the host's localhost is host.docker.internal.
docker run --rm -i \
  -v "$PWD:/load" -w /load \
  -e BFF_URL="${BFF_URL:-http://host.docker.internal:4000}" \
  -e TOKEN="$token" \
  -e VUS="${VUS:-50}" -e DURATION="${DURATION:-60s}" \
  grafana/k6:1.5.0 run --summary-export "$summary" "$script.js"
echo "Summary: load/$summary"
