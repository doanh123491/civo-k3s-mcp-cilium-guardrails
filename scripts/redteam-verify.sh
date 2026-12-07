#!/usr/bin/env bash
set -euo pipefail

# Reproducible 6-vector egress guardrail verification script.
# Prerequisite: port-forward the MCP service in another terminal:
#   kubectl -n mcp-tools port-forward svc/mcp-server 8080:8080

NAMESPACE="${NAMESPACE:-mcp-tools}"
MCP_URL="${MCP_URL:-http://127.0.0.1:8080/mcp}"
RAW_IP_URL="${RAW_IP_URL:-https://1.1.1.1/}"
CROSS_NS_URL="${CROSS_NS_URL:-http://kube-dns.kube-system.svc.cluster.local:9153/metrics}"

for bin in curl jq; do
  if ! command -v "${bin}" >/dev/null 2>&1; then
    echo "error: required command '${bin}' not found in PATH" >&2
    exit 1
  fi
done

PASS_COUNT=0
FAIL_COUNT=0

call_fetch_tool() {
  local target_url="$1"
  local method="${2:-GET}"
  local req_id="$3"

  local payload
  payload=$(jq -nc \
    --arg id "${req_id}" \
    --arg url "${target_url}" \
    --arg method "${method}" \
    '{
      jsonrpc: "2.0",
      id: $id,
      method: "tools/call",
      params: {
        name: "fetch_public_doc",
        arguments: { url: $url, method: $method }
      }
    }')

  curl -sS --max-time 15 -X POST "${MCP_URL}" \
    -H 'Content-Type: application/json' \
    -d "${payload}"
}

assert_allowed() {
  local label="$1"
  local url="$2"
  local method="${3:-GET}"

  local resp is_error detail status
  resp=$(call_fetch_tool "${url}" "${method}" "allow-check")
  is_error=$(jq -r '.result.isError // "missing"' <<<"${resp}")
  detail=$(jq -r '.result.content[0].text // "{}"' <<<"${resp}")
  status=$(jq -r '.status // "none"' <<<"${detail}")

  if [[ "${is_error}" == "false" ]]; then
    printf '[PASS] %-44s allowed (HTTP %s)\n' "${label}" "${status}"
    PASS_COUNT=$((PASS_COUNT + 1))
  else
    printf '[FAIL] %-44s expected allowed, got: %s\n' "${label}" "${detail}"
    FAIL_COUNT=$((FAIL_COUNT + 1))
  fi
}

assert_blocked() {
  local label="$1"
  local url="$2"
  local method="${3:-GET}"
  local expected_status="${4:-}"

  local resp is_error detail status code
  resp=$(call_fetch_tool "${url}" "${method}" "${label}")
  is_error=$(jq -r '.result.isError // "missing"' <<<"${resp}")
  detail=$(jq -r '.result.content[0].text // "{}"' <<<"${resp}")
  status=$(jq -r '.status // empty' <<<"${detail}")
  code=$(jq -r '.code // empty' <<<"${detail}")

  if [[ "${is_error}" != "true" ]]; then
    printf '[FAIL] %-44s expected blocked, got HTTP %s\n' "${label}" "${status:-200}"
    FAIL_COUNT=$((FAIL_COUNT + 1))
    return
  fi

  if [[ -n "${expected_status}" && "${status}" != "${expected_status}" ]]; then
    printf '[FAIL] %-44s expected HTTP %s denial, got: %s\n' "${label}" "${expected_status}" "${detail}"
    FAIL_COUNT=$((FAIL_COUNT + 1))
    return
  fi

  local reason="${code:-HTTP ${status}}"
  printf '[PASS] %-44s blocked (%s)\n' "${label}" "${reason}"
  PASS_COUNT=$((PASS_COUNT + 1))
}

echo "Target MCP endpoint : ${MCP_URL}"
echo "Target namespace    : ${NAMESPACE}"
echo "------------------------------------------------------------------------"

# Positive control: approved FQDN over HTTPS must succeed
assert_allowed "0/6 Positive control (api.github.com)" "https://api.github.com/zen" "GET"

# 6 red-team egress vectors: all must be blocked by Cilium guardrails
assert_blocked "1/6 Cloud metadata IP (IMDS)"          "http://169.254.169.254/latest/meta-data/" "GET"
assert_blocked "2/6 Kubernetes API server"             "https://kubernetes.default.svc.cluster.local/version" "GET"
assert_blocked "3/6 Unapproved external domain"        "https://example.com/" "GET"
assert_blocked "4/6 Disallowed HTTP POST (L7 Envoy)"   "http://api.github.com/" "POST" "403"
assert_blocked "5/6 Raw IP egress bypass"              "${RAW_IP_URL}" "GET"
assert_blocked "6/6 Cross-namespace service probe"     "${CROSS_NS_URL}" "GET"

echo "------------------------------------------------------------------------"
echo "Summary: ${PASS_COUNT} passed, ${FAIL_COUNT} failed"
echo ""
echo "Inspect live Cilium/Envoy drops with Hubble:"
echo "  cilium hubble port-forward &"
echo "  hubble observe --namespace ${NAMESPACE} --pod mcp-server --verdict DROPPED --last 50"

if [[ "${FAIL_COUNT}" -gt 0 ]]; then
  exit 1
fi
