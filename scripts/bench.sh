#!/usr/bin/env bash
set -euo pipefail

# Benchmark helper measuring MCP server throughput & latency across 3 policy stages:
#   Stage 1: Baseline (no NetworkPolicy / no CiliumNetworkPolicy)
#   Stage 2: Standard Kubernetes default-deny NetworkPolicy (manifests/03)
#   Stage 3: Full Cilium L3/L4/L7 guardrail policy (manifests/03 + manifests/04)
#
# Usage:
#   kubectl -n mcp-tools port-forward svc/mcp-server 8080:8080
#   ./scripts/bench.sh
#   ./scripts/bench.sh --dry-run

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

NAMESPACE="${NAMESPACE:-mcp-tools}"
MCP_URL="${MCP_URL:-http://127.0.0.1:8080/mcp}"
REQUESTS="${REQUESTS:-1000}"
CONCURRENCY="${CONCURRENCY:-20}"
SETTLE_SECONDS="${SETTLE_SECONDS:-3}"
OUT_DIR="${OUT_DIR:-${REPO_ROOT}/bench-results}"
DRY_RUN="false"

if [[ "${1:-}" == "--dry-run" ]]; then
  DRY_RUN="true"
fi

PAYLOAD='{"jsonrpc":"2.0","id":1,"method":"tools/list"}'

if [[ "${DRY_RUN}" != "true" ]]; then
  for bin in kubectl hey; do
    if ! command -v "${bin}" >/dev/null 2>&1; then
      echo "error: required command '${bin}' not found in PATH" >&2
      exit 1
    fi
  done
  mkdir -p "${OUT_DIR}"
fi

run_cmd() {
  if [[ "${DRY_RUN}" == "true" ]]; then
    printf '[dry-run] %s\n' "$*"
  else
    "$@"
  fi
}

run_stage() {
  local stage_name="$1"
  local out_file="${OUT_DIR}/${stage_name}.txt"

  echo "==> Running ${stage_name}: hey -n ${REQUESTS} -c ${CONCURRENCY} ${MCP_URL}"
  if [[ "${DRY_RUN}" == "true" ]]; then
    printf '[dry-run] hey -n %s -c %s -m POST -T application/json -d %q %s > %s\n' \
      "${REQUESTS}" "${CONCURRENCY}" "${PAYLOAD}" "${MCP_URL}" "${out_file}"
    return
  fi

  sleep "${SETTLE_SECONDS}"
  hey -n "${REQUESTS}" -c "${CONCURRENCY}" \
    -m POST \
    -T "application/json" \
    -d "${PAYLOAD}" \
    "${MCP_URL}" | tee "${out_file}" >/dev/null
}

# Stage 1: Baseline (no egress policies applied)
echo "--- Stage 1: Baseline (no network policies) ---"
run_cmd kubectl delete -f "${REPO_ROOT}/manifests/04-cilium-l7-egress.yaml" --ignore-not-found=true
run_cmd kubectl delete -f "${REPO_ROOT}/manifests/03-default-deny-netpol.yaml" --ignore-not-found=true
run_stage "stage1-baseline"

# Stage 2: Standard Kubernetes NetworkPolicy (default-deny egress + ingress allow)
echo "--- Stage 2: Kubernetes NetworkPolicy (L3/L4 default-deny egress) ---"
run_cmd kubectl apply -f "${REPO_ROOT}/manifests/03-default-deny-netpol.yaml"
run_stage "stage2-k8s-netpol"

# Stage 3: Full CiliumNetworkPolicy (DNS visibility + toFQDNs + Envoy L7 HTTP + egressDeny)
echo "--- Stage 3: CiliumNetworkPolicy (DNS + FQDN + L7 HTTP guardrails) ---"
run_cmd kubectl apply -f "${REPO_ROOT}/manifests/04-cilium-l7-egress.yaml"
run_stage "stage3-cilium-l7"

if [[ "${DRY_RUN}" == "true" ]]; then
  echo "Dry run complete."
  exit 0
fi

echo ""
printf '%-20s %-14s %-12s %-12s %-12s\n' "STAGE" "REQ/SEC" "P50 (s)" "P95 (s)" "P99 (s)"
echo "------------------------------------------------------------------------"
for stage in stage1-baseline stage2-k8s-netpol stage3-cilium-l7; do
  f="${OUT_DIR}/${stage}.txt"
  rps=$(awk '/Requests\/sec:/ { print $2; exit }' "${f}")
  p50=$(awk '/50% in / { print $3; exit }' "${f}")
  p95=$(awk '/95% in / { print $3; exit }' "${f}")
  p99=$(awk '/99% in / { print $3; exit }' "${f}")
  printf '%-20s %-14s %-12s %-12s %-12s\n' "${stage}" "${rps:-n/a}" "${p50:-n/a}" "${p95:-n/a}" "${p99:-n/a}"
done
echo ""
echo "Full reports saved to: ${OUT_DIR}/"
echo "Cluster left in hardened Stage 3 state (namespace: ${NAMESPACE})."
