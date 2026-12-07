# Hardening Self-Hosted MCP Tool Servers on Civo Kubernetes (K3s) with Cilium Egress Guardrails

Companion repository for hardening a self-hosted Model Context Protocol (MCP) Streamable HTTP tool server on Civo Kubernetes (K3s) with Pod Security hardening, Kubernetes default-deny `NetworkPolicy`, and Cilium `CiliumNetworkPolicy` L3/L4/L7 egress guardrails.

## Why This Exists

An MCP tool server that fetches external URLs (documentation, webhooks, APIs) is a high-value SSRF and lateral-movement pivot if an LLM agent is prompt-injected. Application-level URL filters are easy to bypass through redirects, DNS rebinding, or parser mismatches. Enforcing egress controls in the kernel with Cilium eBPF and Envoy L7 policies constrains blast radius even if the container or tool handler is compromised.

## Architecture

```text
                       +-----------------------------------------+
                       |           Civo Kubernetes (K3s)         |
                       |              CNI: Cilium                |
                       |                                         |
  MCP Client           |  Namespace: mcp-tools (PSS: restricted) |
  POST /mcp ---------->|  +-----------------------------------+  |
  (TCP 8080)           |  | K8s NetworkPolicy (03)            |  |
                       |  | Ingress: TCP 8080 | Egress: DENY  |  |
                       |  +-----------------+-----------------+  |
                       |                    |                    |
                       |  +-----------------v-----------------+  |
                       |  | Pod: mcp-server (Node.js 22)      |  |
                       |  | - automountServiceAccountToken: F |  |
                       |  | - runAsNonRoot (UID 10001)        |  |
                       |  | - readOnlyRootFilesystem: true    |  |
                       |  | - capabilities.drop: [ALL]        |  |
                       |  | - seccompProfile: RuntimeDefault  |  |
                       |  +-----------------+-----------------+  |
                       |                    |                    |
                       |  +-----------------v-----------------+  |
                       |  | CiliumNetworkPolicy (04)          |  |
                       |  | eBPF Datapath + Envoy L7 Proxy    |  |
                       |  +----+------------+------------+----+  |
                       +-------|------------|------------|-------+
                               |            |            |
            ALLOWED            |  ALLOWED   |            | DROPPED (egressDeny / default-deny)
      +------------------------+            |            +---------------------------+
      v                                     v                                        v
  CoreDNS (kube-system)           api.github.com                         - 169.254.169.254/32 (IMDS)
  UDP/TCP 53 (DNS proxy)          - TCP 80: HTTP GET only (403 on POST)  - 10/8, 172.16/12, 192.168/16
                                  - TCP 443: FQDN-pinned TLS             - kube-apiserver entity
                                                                         - Unapproved FQDNs & raw IPs
                                                                         - Cross-namespace services
```

## Repository Layout

| Path | Purpose |
| --- | --- |
| `src/server.mjs` | Zero-dependency Node.js 22+ Streamable HTTP MCP server (`fetch_public_doc`, `/healthz`, JSON logging, timeout/byte caps, graceful shutdown) |
| `test/server.test.mjs` | Live localhost integration tests (`node --test`) covering MCP JSON-RPC, truncation, timeout, and error paths |
| `Dockerfile` | Multi-stage `node:22-alpine` non-root (`10001:10001`) container image |
| `manifests/01-namespace.yaml` | `mcp-tools` namespace with `restricted` Pod Security Admission |
| `manifests/02-mcp-deployment.yaml` | Hardened `ServiceAccount`, `Deployment`, and `ClusterIP` `Service` |
| `manifests/03-default-deny-netpol.yaml` | Standard Kubernetes default-deny egress `NetworkPolicy` + cluster ingress allow |
| `manifests/04-cilium-l7-egress.yaml` | `CiliumNetworkPolicy` with CoreDNS visibility, `toFQDNs`, Envoy L7 `GET`-only HTTP, and `egressDeny` |
| `scripts/redteam-verify.sh` | Reproducible 6-vector egress verification script + Hubble drop inspection command |
| `scripts/bench.sh` | `hey -n 1000 -c 20` latency/throughput benchmark across all 3 policy stages |

## Local Quickstart ($0, No Cluster Required)

Requires Node.js 22 or newer. No `npm install` needed.

```bash
# 1. Run unit and live localhost HTTP integration tests
node --test

# 2. Start the MCP server locally
node src/server.mjs
```

Test the endpoints from a second shell:

```bash
# Health check
curl -s http://127.0.0.1:8080/healthz | jq .

# MCP initialize
curl -s -X POST http://127.0.0.1:8080/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"curl","version":"1.0"}}}' | jq .

# List available tools
curl -s -X POST http://127.0.0.1:8080/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' | jq .

# Call fetch_public_doc
curl -s -X POST http://127.0.0.1:8080/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"fetch_public_doc","arguments":{"url":"https://api.github.com/zen"}}}' | jq .
```

## Civo Kubernetes (K3s) + Cilium Quickstart

### 1. Provision a Civo K3s cluster with Cilium CNI

```bash
civo kubernetes create mcp-guardrails \
  --nodes 2 \
  --size g4s.kube.medium \
  --cni-plugin=cilium \
  --save \
  --wait

kubectl get nodes -o wide
cilium status --wait
```

### 2. Build and push the container image

```bash
export IMAGE="ghcr.io/<your-org>/civo-mcp-egress-demo:v1.0.0"
docker build -t "${IMAGE}" .
docker push "${IMAGE}"
```

Update the `image:` field in `manifests/02-mcp-deployment.yaml` (or patch after applying via `kubectl -n mcp-tools set image deployment/mcp-server mcp-server="${IMAGE}"`).

### 3. Deploy the namespace, hardened server, and policies

```bash
kubectl apply -f manifests/01-namespace.yaml
kubectl apply -f manifests/02-mcp-deployment.yaml
kubectl -n mcp-tools rollout status deployment/mcp-server

# Stage 2: Kubernetes L3/L4 default-deny egress
kubectl apply -f manifests/03-default-deny-netpol.yaml

# Stage 3: Cilium DNS visibility + FQDN allowlist + L7 GET-only + egressDeny
kubectl apply -f manifests/04-cilium-l7-egress.yaml
```

### 4. Verify all 6 red-team egress vectors

Port-forward the service in one terminal:

```bash
kubectl -n mcp-tools port-forward svc/mcp-server 8080:8080
```

Run the verification script in another terminal:

```bash
./scripts/redteam-verify.sh
```

Watch denied packets and L7 Envoy verdicts in real time with Hubble:

```bash
cilium hubble enable
cilium hubble port-forward &
hubble observe --namespace mcp-tools --pod mcp-server --verdict DROPPED --follow
```

### 5. Benchmark across policy stages

Requires [`hey`](https://github.com/rakyll/hey):

```bash
# Preview stage transitions without modifying the cluster
./scripts/bench.sh --dry-run

# Run hey -n 1000 -c 20 across Stage 1 (baseline), Stage 2 (K8s NetPol), and Stage 3 (Cilium L7)
./scripts/bench.sh
```

## Policy Design Notes

- **L7 HTTP inspection on port 80 vs. TLS on port 443:** Cilium's `rules.http` uses Envoy to parse cleartext HTTP. Attaching `rules.http` directly to TCP `443` without Cilium TLS origination / SDS certificates breaks TLS handshakes. `manifests/04-cilium-l7-egress.yaml` enforces L7 `GET`-only filtering on TCP `80` and L4 FQDN-pinned TLS egress on TCP `443`.
- **`egressDeny` + `toCIDR` with CoreDNS:** In Cilium's identity model, `toCIDR` rules match external/CIDR identities while CoreDNS pods have cluster endpoint identities (`k8s:io.kubernetes.pod.namespace=kube-system`, `k8s-app=kube-dns`). Blocking `169.254.169.254/32` and RFC1918 ranges in `egressDeny` prevents DNS-rebinding bypasses without breaking CoreDNS lookups selected via `toEndpoints`.
- **Application-layer hygiene:** Even with Cilium enforcing the network boundary, `src/server.mjs` sets `redirect: "manual"`, enforces strict `FETCH_TIMEOUT_MS` (default `5000` ms) and `MAX_RESPONSE_BYTES` (default `65536` bytes), and restricts incoming JSON-RPC bodies to `32768` bytes.

## License

MIT — see [LICENSE](./LICENSE).
