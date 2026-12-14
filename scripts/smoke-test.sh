#!/bin/bash
# Smoke tests after a deploy: every public entry point answers.
# Usage: scripts/smoke-test.sh <web-url> <ops-url> <api-url>
# Each check retries for about a minute (SMOKE_TRIES x 5 s), so load balancers can finish
# registering targets.
set -euo pipefail
tries="${SMOKE_TRIES:-12}"

if [ "$#" -ne 3 ]; then
  echo "usage: $0 <web-url> <ops-url> <api-url>" >&2
  exit 2
fi
web="${1%/}" ops="${2%/}" api="${3%/}"
failures=0

# check <name> <expected text in the body> <curl args...>
check() {
  local name="$1" expected="$2"
  shift 2
  local body
  for _ in $(seq 1 "$tries"); do
    if body=$(curl --silent --show-error --fail --max-time 10 "$@" 2>&1) &&
      [[ "$body" == *"$expected"* ]]; then
      echo "ok    $name"
      return 0
    fi
    sleep 5
  done
  echo "FAIL  $name: ${body:0:200}"
  failures=$((failures + 1))
}

check "web is up" '"status":"ok"' "$web/api/health"
check "ops is up" '"status":"ok"' "$ops/api/health"
check "web sign-in page renders" '<html' "$web/signin"
check "BFF is ready (API Gateway)" '"status"' "$api/health/ready"
check "BFF answers GraphQL (API Gateway)" '"__typename"' \
  -X POST "$api/graphql" -H 'content-type: application/json' \
  -d '{"query":"{ __typename }"}'

if [ "$failures" -gt 0 ]; then
  echo "$failures smoke test(s) failed"
  exit 1
fi
echo "all smoke tests passed"
