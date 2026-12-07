import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createMcpServer } from '../src/server.mjs';

function listenEphemeral(server) {
  return new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolveListen(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolveClose) => {
    server.close(() => resolveClose());
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
  });
}

describe('MCP Streamable HTTP server', () => {
  let upstreamServer;
  let upstreamUrl;
  let mcpInstance;
  let mcpUrl;
  const slowTimers = new Set();

  before(async () => {
    upstreamServer = http.createServer((req, res) => {
      const path = new URL(req.url || '/', 'http://127.0.0.1').pathname;

      if (path === '/doc' && req.method === 'GET') {
        const body = JSON.stringify({ message: 'upstream-ok', source: 'local-stub' });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(body);
        return;
      }

      if (path === '/doc' && req.method === 'POST') {
        res.writeHead(403, { 'content-type': 'text/plain' });
        res.end('Access denied');
        return;
      }

      if (path === '/large') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('A'.repeat(4096));
        return;
      }

      if (path === '/slow') {
        const timer = setTimeout(() => {
          slowTimers.delete(timer);
          if (!res.destroyed) {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('too late');
          }
        }, 1500);
        timer.unref();
        slowTimers.add(timer);
        return;
      }

      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    });

    upstreamUrl = await listenEphemeral(upstreamServer);

    mcpInstance = createMcpServer({
      fetchTimeoutMs: 250,
      maxResponseBytes: 256,
      maxRequestBytes: 4096,
      logLevel: 'silent'
    });
    mcpUrl = await listenEphemeral(mcpInstance.server);
  });

  after(async () => {
    for (const timer of slowTimers) {
      clearTimeout(timer);
    }
    await Promise.all([closeServer(mcpInstance.server), closeServer(upstreamServer)]);
  });

  async function postMcp(body, raw = false) {
    return fetch(`${mcpUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: raw ? body : JSON.stringify(body)
    });
  }

  it('serves GET /healthz with status ok', async () => {
    const res = await fetch(`${mcpUrl}/healthz`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'ok');
    assert.equal(body.service, 'civo-mcp-egress-demo');
    assert.equal(typeof body.uptimeSeconds, 'number');
  });

  it('handles MCP JSON-RPC initialize handshake', async () => {
    const res = await postMcp({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' }
      }
    });

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.jsonrpc, '2.0');
    assert.equal(body.id, 1);
    assert.equal(body.result.protocolVersion, '2025-03-26');
    assert.deepEqual(body.result.capabilities, { tools: { listChanged: false } });
    assert.equal(body.result.serverInfo.name, 'civo-mcp-egress-demo');
  });

  it('accepts notifications/initialized with 202 and empty body', async () => {
    const res = await postMcp({
      jsonrpc: '2.0',
      method: 'notifications/initialized'
    });

    assert.equal(res.status, 202);
    const text = await res.text();
    assert.equal(text, '');
  });

  it('lists fetch_public_doc via tools/list', async () => {
    const res = await postMcp({
      jsonrpc: '2.0',
      id: 'list-1',
      method: 'tools/list'
    });

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.id, 'list-1');
    assert.equal(body.result.tools.length, 1);
    assert.equal(body.result.tools[0].name, 'fetch_public_doc');
    assert.deepEqual(body.result.tools[0].inputSchema.required, ['url']);
  });

  it('executes tools/call fetch_public_doc against live local HTTP upstream', async () => {
    const res = await postMcp({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'fetch_public_doc',
        arguments: { url: `${upstreamUrl}/doc` }
      }
    });

    assert.equal(res.status, 200);
    const rpc = await res.json();
    assert.equal(rpc.result.isError, false);
    const toolPayload = JSON.parse(rpc.result.content[0].text);
    assert.equal(toolPayload.status, 200);
    assert.equal(toolPayload.method, 'GET');
    assert.equal(toolPayload.truncated, false);
    assert.deepEqual(JSON.parse(toolPayload.body), {
      message: 'upstream-ok',
      source: 'local-stub'
    });
  });

  it('enforces maxResponseBytes truncation cap on oversized upstream bodies', async () => {
    const res = await postMcp({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'fetch_public_doc',
        arguments: { url: `${upstreamUrl}/large` }
      }
    });

    assert.equal(res.status, 200);
    const rpc = await res.json();
    assert.equal(rpc.result.isError, false);
    const toolPayload = JSON.parse(rpc.result.content[0].text);
    assert.equal(toolPayload.truncated, true);
    assert.equal(toolPayload.bytesRead, 256);
    assert.equal(toolPayload.body.length, 256);
  });

  it('aborts slow upstream requests at fetchTimeoutMs and sets isError', async () => {
    const res = await postMcp({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'fetch_public_doc',
        arguments: { url: `${upstreamUrl}/slow` }
      }
    });

    assert.equal(res.status, 200);
    const rpc = await res.json();
    assert.equal(rpc.result.isError, true);
    const toolPayload = JSON.parse(rpc.result.content[0].text);
    assert.equal(toolPayload.code, 'ETIMEDOUT');
  });

  it('surfaces upstream HTTP 403 L7 denial as isError: true', async () => {
    const res = await postMcp({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'fetch_public_doc',
        arguments: { url: `${upstreamUrl}/doc`, method: 'POST' }
      }
    });

    assert.equal(res.status, 200);
    const rpc = await res.json();
    assert.equal(rpc.result.isError, true);
    const toolPayload = JSON.parse(rpc.result.content[0].text);
    assert.equal(toolPayload.status, 403);
    assert.equal(toolPayload.body, 'Access denied');
  });

  it('rejects non-http URL schemes cleanly', async () => {
    const res = await postMcp({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'fetch_public_doc',
        arguments: { url: 'file:///etc/passwd' }
      }
    });

    assert.equal(res.status, 200);
    const rpc = await res.json();
    assert.equal(rpc.result.isError, true);
    const toolPayload = JSON.parse(rpc.result.content[0].text);
    assert.equal(toolPayload.code, 'UNSUPPORTED_PROTOCOL');
  });

  it('returns JSON-RPC -32700 parse error for malformed JSON', async () => {
    const res = await postMcp('{"jsonrpc":"2.0", broken', true);
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.jsonrpc, '2.0');
    assert.equal(body.id, null);
    assert.equal(body.error.code, -32700);
  });

  it('returns JSON-RPC -32600 for invalid JSON-RPC envelopes', async () => {
    const res = await postMcp({ jsonrpc: '1.0', id: 7, method: 'ping' });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error.code, -32600);
  });

  it('returns JSON-RPC -32601 for unknown methods and 405 on GET /mcp', async () => {
    const unknownRes = await postMcp({ jsonrpc: '2.0', id: 8, method: 'resources/list' });
    assert.equal(unknownRes.status, 200);
    const unknownBody = await unknownRes.json();
    assert.equal(unknownBody.error.code, -32601);

    const getRes = await fetch(`${mcpUrl}/mcp`);
    assert.equal(getRes.status, 405);
    assert.equal(getRes.headers.get('allow'), 'POST');
  });
});
