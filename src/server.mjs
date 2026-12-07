import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const SERVICE_NAME = 'civo-mcp-egress-demo';
const SERVICE_VERSION = '1.0.0';
const MCP_PROTOCOL_VERSION = '2025-03-26';

const DEFAULT_PORT = 8080;
const DEFAULT_HOST = '0.0.0.0';
const DEFAULT_FETCH_TIMEOUT_MS = 5000;
const MAX_ALLOWED_TIMEOUT_MS = 15000;
const DEFAULT_MAX_RESPONSE_BYTES = 65536;
const DEFAULT_MAX_REQUEST_BYTES = 32768;

const ALLOWED_FETCH_METHODS = new Set(['GET', 'POST']);

export const FETCH_PUBLIC_DOC_TOOL = Object.freeze({
  name: 'fetch_public_doc',
  description:
    'Fetch a public HTTP/HTTPS document with strict timeout and response byte cap. Designed to validate Kubernetes and Cilium egress guardrails.',
  inputSchema: {
    type: 'object',
    required: ['url'],
    additionalProperties: false,
    properties: {
      url: {
        type: 'string',
        description: 'Target http:// or https:// URL to fetch.'
      },
      method: {
        type: 'string',
        enum: ['GET', 'POST'],
        default: 'GET',
        description: 'HTTP method (defaults to GET; POST is supported to verify L7 GET-only enforcement).'
      }
    }
  }
});

function parsePositiveInt(raw, fallback, max = Number.MAX_SAFE_INTEGER) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const parsed = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, max);
}

function createLogger(level = 'info', sink = (line) => process.stdout.write(`${line}\n`)) {
  const rank = { silent: 0, error: 1, info: 2 };
  const threshold = rank[level] ?? rank.info;

  return function log(msgLevel, event, fields = {}) {
    if ((rank[msgLevel] ?? rank.info) > threshold) return;
    const entry = {
      ts: new Date().toISOString(),
      level: msgLevel,
      service: SERVICE_NAME,
      event,
      ...fields
    };
    sink(JSON.stringify(entry));
  };
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...extraHeaders
  });
  res.end(body);
}

function jsonRpcSuccess(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function jsonRpcError(id, code, message, data) {
  const error = data === undefined ? { code, message } : { code, message, data };
  return { jsonrpc: '2.0', id, error };
}

function readRequestBody(req, maxBytes) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      rejectBody(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        const err = new Error(`Request body exceeded ${maxBytes} byte limit`);
        err.code = 'PAYLOAD_TOO_LARGE';
        req.pause();
        fail(err);
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolveBody(Buffer.concat(chunks).toString('utf8'));
    });

    req.on('error', fail);
    req.on('aborted', () => {
      const err = new Error('Request aborted by client');
      err.code = 'REQUEST_ABORTED';
      fail(err);
    });
  });
}

function extractErrorCode(err) {
  if (!err || typeof err !== 'object') return 'UNKNOWN_ERROR';
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return 'ETIMEDOUT';
  if (typeof err.code === 'string' && err.code) return err.code;
  if (err.cause && typeof err.cause === 'object' && typeof err.cause.code === 'string') {
    return err.cause.code;
  }
  return err.name || 'FETCH_ERROR';
}

export async function fetchPublicDoc({
  url,
  method = 'GET',
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  fetchImpl = fetch
}) {
  if (typeof url !== 'string' || url.trim() === '') {
    const err = new Error('URL must be a non-empty string');
    err.code = 'INVALID_URL';
    throw err;
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    const err = new Error('Invalid URL syntax');
    err.code = 'INVALID_URL';
    throw err;
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    const err = new Error(`Unsupported URL protocol: ${parsedUrl.protocol}`);
    err.code = 'UNSUPPORTED_PROTOCOL';
    throw err;
  }

  const normalizedMethod = String(method || 'GET').toUpperCase();
  if (!ALLOWED_FETCH_METHODS.has(normalizedMethod)) {
    const err = new Error(`Unsupported HTTP method: ${normalizedMethod}`);
    err.code = 'UNSUPPORTED_METHOD';
    throw err;
  }

  const response = await fetchImpl(parsedUrl.toString(), {
    method: normalizedMethod,
    headers: {
      'user-agent': `${SERVICE_NAME}/${SERVICE_VERSION}`,
      accept: 'application/json, text/plain;q=0.9, */*;q=0.1'
    },
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs)
  });

  const chunks = [];
  let bytesRead = 0;
  let truncated = false;

  if (response.body) {
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const remaining = maxResponseBytes - bytesRead;
        if (value.byteLength > remaining) {
          if (remaining > 0) {
            chunks.push(Buffer.from(value.subarray(0, remaining)));
            bytesRead += remaining;
          }
          truncated = true;
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(Buffer.from(value));
        bytesRead += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
  }

  const body = Buffer.concat(chunks).toString('utf8');

  return {
    ok: response.ok,
    status: response.status,
    url: parsedUrl.toString(),
    method: normalizedMethod,
    contentType: response.headers.get('content-type') || 'application/octet-stream',
    bytesRead,
    truncated,
    body
  };
}

function isValidRpcId(id) {
  return id === null || typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
}

export function createMcpServer(options = {}) {
  const fetchTimeoutMs = parsePositiveInt(
    options.fetchTimeoutMs ?? process.env.FETCH_TIMEOUT_MS,
    DEFAULT_FETCH_TIMEOUT_MS,
    MAX_ALLOWED_TIMEOUT_MS
  );
  const maxResponseBytes = parsePositiveInt(
    options.maxResponseBytes ?? process.env.MAX_RESPONSE_BYTES,
    DEFAULT_MAX_RESPONSE_BYTES
  );
  const maxRequestBytes = parsePositiveInt(
    options.maxRequestBytes ?? process.env.MAX_REQUEST_BYTES,
    DEFAULT_MAX_REQUEST_BYTES
  );
  const log = createLogger(
    options.logLevel ?? process.env.LOG_LEVEL ?? 'info',
    options.logSink
  );
  const fetchImpl = options.fetchImpl ?? fetch;

  async function handleRpcRequest(payload, requestId) {
    const { id, method, params } = payload;

    switch (method) {
      case 'initialize':
        return jsonRpcSuccess(id, {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {
            tools: { listChanged: false }
          },
          serverInfo: {
            name: SERVICE_NAME,
            version: SERVICE_VERSION
          }
        });

      case 'ping':
        return jsonRpcSuccess(id, {});

      case 'tools/list':
        return jsonRpcSuccess(id, {
          tools: [FETCH_PUBLIC_DOC_TOOL]
        });

      case 'tools/call': {
        if (!params || typeof params !== 'object' || Array.isArray(params)) {
          return jsonRpcError(id, -32602, 'Invalid params: expected object');
        }

        const { name, arguments: toolArgs } = params;
        if (name !== FETCH_PUBLIC_DOC_TOOL.name) {
          return jsonRpcError(id, -32602, `Unknown tool: ${String(name)}`);
        }

        if (!toolArgs || typeof toolArgs !== 'object' || Array.isArray(toolArgs)) {
          return jsonRpcError(id, -32602, 'Invalid params: tool arguments must be an object');
        }

        const targetUrl = toolArgs.url;
        const targetMethod = toolArgs.method ?? 'GET';
        if (typeof targetUrl !== 'string' || targetUrl.trim() === '') {
          return jsonRpcError(id, -32602, 'Invalid params: arguments.url must be a non-empty string');
        }

        const startedAt = Date.now();
        try {
          const result = await fetchPublicDoc({
            url: targetUrl,
            method: targetMethod,
            timeoutMs: fetchTimeoutMs,
            maxResponseBytes,
            fetchImpl
          });

          log('info', 'tool_call', {
            requestId,
            tool: name,
            method: result.method,
            url: result.url,
            status: result.status,
            bytesRead: result.bytesRead,
            truncated: result.truncated,
            durationMs: Date.now() - startedAt
          });

          return jsonRpcSuccess(id, {
            content: [{ type: 'text', text: JSON.stringify(result) }],
            isError: !result.ok
          });
        } catch (err) {
          const code = extractErrorCode(err);
          const errorPayload = {
            url: targetUrl,
            method: String(targetMethod).toUpperCase(),
            code,
            error: err instanceof Error ? err.message : String(err)
          };

          log('error', 'tool_fetch_error', {
            requestId,
            tool: name,
            ...errorPayload,
            durationMs: Date.now() - startedAt
          });

          return jsonRpcSuccess(id, {
            content: [{ type: 'text', text: JSON.stringify(errorPayload) }],
            isError: true
          });
        }
      }

      default:
        return jsonRpcError(id, -32601, `Method not found: ${method}`);
    }
  }

  const server = http.createServer(async (req, res) => {
    const requestId = randomUUID();
    const startedAt = Date.now();
    const urlPath = new URL(req.url || '/', 'http://localhost').pathname;
    const headers = { 'x-request-id': requestId };

    try {
      if (urlPath === '/healthz') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          sendJson(res, 405, { error: 'Method Not Allowed' }, { ...headers, allow: 'GET, HEAD' });
          return;
        }
        const healthPayload = {
          status: 'ok',
          service: SERVICE_NAME,
          version: SERVICE_VERSION,
          uptimeSeconds: Math.floor(process.uptime())
        };
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', ...headers });
          res.end();
          return;
        }
        sendJson(res, 200, healthPayload, headers);
        return;
      }

      if (urlPath !== '/mcp') {
        sendJson(res, 404, { error: 'Not Found' }, headers);
        return;
      }

      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Method Not Allowed' }, { ...headers, allow: 'POST' });
        return;
      }

      let rawBody;
      try {
        rawBody = await readRequestBody(req, maxRequestBytes);
      } catch (err) {
        if (err && err.code === 'PAYLOAD_TOO_LARGE') {
          sendJson(
            res,
            413,
            jsonRpcError(null, -32600, `Payload exceeds ${maxRequestBytes} byte limit`),
            headers
          );
          return;
        }
        throw err;
      }

      let payload;
      try {
        payload = JSON.parse(rawBody);
      } catch {
        sendJson(res, 400, jsonRpcError(null, -32700, 'Parse error: invalid JSON'), headers);
        return;
      }

      const hasId = payload && typeof payload === 'object' && Object.hasOwn(payload, 'id');
      if (
        !payload ||
        typeof payload !== 'object' ||
        Array.isArray(payload) ||
        payload.jsonrpc !== '2.0' ||
        typeof payload.method !== 'string' ||
        payload.method.trim() === '' ||
        (hasId && !isValidRpcId(payload.id))
      ) {
        sendJson(res, 400, jsonRpcError(null, -32600, 'Invalid Request'), headers);
        return;
      }

      // JSON-RPC notifications omit "id" and receive 202 Accepted per MCP Streamable HTTP.
      if (!hasId) {
        res.writeHead(202, headers);
        res.end();
        log('info', 'request_complete', {
          requestId,
          path: urlPath,
          rpcMethod: payload.method,
          notification: true,
          statusCode: 202,
          durationMs: Date.now() - startedAt
        });
        return;
      }

      const rpcResponse = await handleRpcRequest(payload, requestId);
      sendJson(res, 200, rpcResponse, headers);

      log('info', 'request_complete', {
        requestId,
        path: urlPath,
        rpcMethod: payload.method,
        statusCode: 200,
        rpcErrorCode: rpcResponse.error?.code ?? null,
        durationMs: Date.now() - startedAt
      });
    } catch (err) {
      log('error', 'unhandled_request_error', {
        requestId,
        path: urlPath,
        error: err instanceof Error ? err.message : String(err)
      });
      if (!res.headersSent) {
        sendJson(res, 500, jsonRpcError(null, -32603, 'Internal error'), headers);
      } else {
        res.end();
      }
    }
  });

  server.requestTimeout = fetchTimeoutMs + 5000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 5000;

  function close() {
    return new Promise((resolveClose, rejectClose) => {
      server.close((err) => {
        if (err) rejectClose(err);
        else resolveClose();
      });
      server.closeIdleConnections?.();
    });
  }

  return { server, close, log };
}

function startCliServer() {
  const port = parsePositiveInt(process.env.PORT, DEFAULT_PORT, 65535);
  const host = process.env.HOST || DEFAULT_HOST;
  const { server, close, log } = createMcpServer();

  server.listen(port, host, () => {
    const address = server.address();
    log('info', 'server_start', {
      host: typeof address === 'object' && address ? address.address : host,
      port: typeof address === 'object' && address ? address.port : port,
      fetchTimeoutMs: parsePositiveInt(
        process.env.FETCH_TIMEOUT_MS,
        DEFAULT_FETCH_TIMEOUT_MS,
        MAX_ALLOWED_TIMEOUT_MS
      ),
      maxResponseBytes: parsePositiveInt(
        process.env.MAX_RESPONSE_BYTES,
        DEFAULT_MAX_RESPONSE_BYTES
      )
    });
  });

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log('info', 'shutdown_start', { signal });

    const forceTimer = setTimeout(() => {
      log('error', 'shutdown_forced', { signal });
      process.exit(1);
    }, 10000);
    forceTimer.unref();

    try {
      await close();
      log('info', 'shutdown_complete', { signal });
      process.exit(0);
    } catch (err) {
      log('error', 'shutdown_error', {
        signal,
        error: err instanceof Error ? err.message : String(err)
      });
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

const isMain =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  startCliServer();
}
