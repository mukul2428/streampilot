#!/usr/bin/env bash
# StreamPilot on a local Kubernetes cluster (kind), next to the docker compose infrastructure.
#   1. the cluster, unless it exists
#   2. the images, built with the same Dockerfiles as AWS and loaded into the node
#   3. the Secret the chart reads (local development values only)
#   4. helm upgrade --install with values-kind.yaml; the migrate Job runs first
#
# Needs: docker, kind, kubectl, helm, and `pnpm infra:up` already running.
# Stop `pnpm dev` first: the cluster serves on the same ports (3000, 3001, 4000, 4005).
# SKIP_BUILD=1 reuses the images already built.
set -euo pipefail
cd "$(dirname "$0")/.."

cluster=streampilot
namespace=streampilot
tag=dev
node_services=(bff catalog entitlement playback workflow mcp-server)

for tool in docker kind kubectl helm; do
  command -v "$tool" > /dev/null || { echo "kind-up: $tool is not installed" >&2; exit 1; }
done
curl -fsS -o /dev/null http://localhost:8080/realms/streampilot ||
  { echo "kind-up: Keycloak is not answering; run pnpm infra:up first" >&2; exit 1; }

# --- 1. Cluster -------------------------------------------------------------------------
if ! kind get clusters | grep -qx "$cluster"; then
  kind create cluster --config deploy/kind/cluster.yaml --wait 120s
fi
kubectl config use-context "kind-$cluster" > /dev/null

# --- 2. Images --------------------------------------------------------------------------
images=()
build() { # build <name> <dockerfile> [build args...]
  local name=$1 file=$2
  shift 2
  images+=("streampilot/$name:$tag")
  [[ "${SKIP_BUILD:-}" == 1 ]] && return
  echo "Building streampilot/$name"
  docker build --quiet -f "$file" -t "streampilot/$name:$tag" "$@" . > /dev/null
}
for name in "${node_services[@]}"; do
  build "$name" docker/node.Dockerfile --build-arg "PACKAGE=@streampilot/$name"
done
build web docker/next.Dockerfile --build-arg APP=web
build ops docker/next.Dockerfile --build-arg APP=ops
build ai docker/ai.Dockerfile
build migrate docker/migrate.Dockerfile
kind load docker-image --name "$cluster" "${images[@]}"

# --- 3. Secret (local development values, as in the .env.example files) -----------------
kubectl create namespace "$namespace" --dry-run=client -o yaml | kubectl apply -f - > /dev/null
db=host.docker.internal:5432
kubectl -n "$namespace" create secret generic streampilot --dry-run=client -o yaml \
  --from-literal=internal-token-secret=change-me-local-only-32-characters-min \
  --from-literal=auth-secret="$(openssl rand -base64 32)" \
  --from-literal=web-client-secret=streampilot-web-dev-secret \
  --from-literal=ops-client-secret=streampilot-ops-dev-secret \
  --from-literal=camunda-password=demo \
  --from-literal=postgres-user=streampilot \
  --from-literal=postgres-password=streampilot \
  --from-literal=catalog-db-password=catalog_svc \
  --from-literal=ai-db-password=ai_svc \
  --from-literal=catalog-database-url="postgresql://catalog_svc:catalog_svc@$db/catalog?schema=catalog" \
  --from-literal=ai-database-url="postgresql://ai_svc:ai_svc@$db/ai" |
  kubectl apply -f - > /dev/null

# --- 4. Release ---------------------------------------------------------------------------
upgrade=0
helm -n "$namespace" status streampilot > /dev/null 2>&1 && upgrade=1
helm upgrade --install streampilot deploy/helm/streampilot \
  --namespace "$namespace" \
  -f deploy/helm/streampilot/values-kind.yaml \
  --wait --timeout 10m
# Same tag every build: on an upgrade, restart so the pods run the images just loaded.
if [[ $upgrade == 1 ]]; then
  kubectl -n "$namespace" rollout restart deployment > /dev/null
  for deployment in $(kubectl -n "$namespace" get deployment -o name); do
    kubectl -n "$namespace" rollout status "$deployment" --timeout 5m
  done
fi

cat <<'MSG'

StreamPilot is running on kind (namespace streampilot):
  Web     http://localhost:3000
  Ops     http://localhost:3001
  BFF     http://localhost:4000/graphql
  MCP     http://localhost:4005/mcp

  kubectl -n streampilot get pods
  scripts/kind-down.sh   (deletes the cluster; the compose infrastructure keeps running)
MSG
