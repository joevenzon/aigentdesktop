import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { McpRegistry, normalizeServers, toolAlias, validateServers } from '../src/mcp';
import { ToolAuthorizer } from '../src/approvals';

// Transport tests explicitly authorize their fixture servers; production has no allow fallback.
const fixtureAuthorization: ToolAuthorizer = {
  acceptServer: async () => undefined,
  checkServer: () => undefined,
  authorize: async () => ({ check: () => undefined })
};

test('MCP accepts standard named server configuration and infers transports', () => {
  const configuration = { mcpServers: {
    time: { command: 'uvx', args: ['mcp-server-time'] },
    remote: { url: 'https://example.com/mcp', headers: { Authorization: 'Bearer ${secret:token}' } },
    events: { type: 'sse', url: 'https://example.com/sse', enabled: false }
  } };
  const servers = validateServers(configuration);
  assert.deepEqual(servers.map(({ id, transport }) => ({ id, transport })), [
    { id: 'time', transport: 'stdio' }, { id: 'remote', transport: 'http' }, { id: 'events', transport: 'sse' }
  ]);
  assert.deepEqual(servers[0]?.args, ['mcp-server-time']);
  assert.deepEqual(validateServers(configuration.mcpServers), servers);
  const normalized = normalizeServers(servers);
  assert.deepEqual(normalized.time, configuration.mcpServers.time);
  assert.deepEqual(validateServers(normalized), servers);
  servers[0]!.args!.push('changed');
  assert.deepEqual(configuration.mcpServers.time.args, ['mcp-server-time']);
});

test('MCP named server configuration rejects invalid shapes and fields', () => {
  for (const raw of [null, 'invalid', { mcpServers: [] }, { mcpServers: null }, { time: null },
    { 'bad name': { command: 'uvx' } }, { time: { command: 'uvx', unknown: true } },
    { time: { command: 'uvx', args: 'invalid' } }, { time: { command: 'uvx', type: 'invalid' } },
    { time: { command: 'uvx', url: 'https://example.com' } }, { time: { url: 'file:///private' } },
    { time: { command: 'uvx', env: { TOKEN: 123 } } }, { time: { command: 'uvx', enabled: 'false' } },
    { mcpServers: {}, unexpected: true }]) {
    assert.throws(() => validateServers(raw));
  }
  assert.throws(() => validateServers(Object.fromEntries(Array.from({ length: 51 }, (_, i) => [String(i), { command: 'uvx' }]))), /up to 50/);
});

test('MCP stdio connects to a real external process, discovers paginated tools, and interpolates secrets', async () => {
  process.env.AIGENT_TEST_ENV = 'environment';
  const registry = new McpRegistry(5000, async name => name === 'test' ? 'secret-value' : undefined, process.cwd(), fixtureAuthorization);
  const statuses: string[] = [];
  try {
    await registry.connect({ fixture: { command: process.execPath,
      args: [resolve('test/fixtures/mcp-server.mjs')], env: { TEST_MCP_SECRET: '${secret:test}', TEST_MCP_ENV: '${env:AIGENT_TEST_ENV}' } } },
    new AbortController().signal, (_, status) => statuses.push(status));
    assert.equal(registry.definitions.length, 2); assert.equal(statuses.at(-1), '2 tools ready');
    const result = await registry.call(toolAlias('fixture', 'echo'), { value: 'hello MCP' }, new AbortController().signal);
    assert.equal(result.text, 'hello MCP');
    const secret = await registry.call(toolAlias('fixture', 'secret-check'), {}, new AbortController().signal);
    assert.equal(secret.text, 'secret-value:environment');
    await assert.rejects(registry.call('nonexistent', {}, new AbortController().signal), /Unknown MCP tool/);
  } finally { delete process.env.AIGENT_TEST_ENV; await registry.close(); }
});

for (const mode of ['http', 'sse'] as const) test(`Remote MCP ${mode} discovers and calls tools with authentication on every request`, async () => {
  const mcp = new Server({ name: `test-${mode}`, version: '1' }, { capabilities: { tools: {} } });
  mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'echo', inputSchema: { type: 'object', properties: {} } }] }));
  mcp.setRequestHandler(CallToolRequestSchema, async request => ({ content: [{ type: 'text', text: `Remote ${request.params.arguments?.value}` }] }));
  const authHeaders: (string | undefined)[] = [];
  let transport: StreamableHTTPServerTransport | SSEServerTransport | undefined;
  if (mode === 'http') { transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID }); await mcp.connect(transport); }
  const http = createServer((request, response) => {
    authHeaders.push(request.headers.authorization);
    if (request.headers.authorization !== 'Bearer test-token') { response.writeHead(401).end(); return; }
    void (async () => {
      if (mode === 'http') await (transport as StreamableHTTPServerTransport).handleRequest(request, response);
      else if (request.method === 'GET') { transport = new SSEServerTransport('/messages', response); await mcp.connect(transport); }
      else await (transport as SSEServerTransport).handlePostMessage(request, response);
    })().catch(error => { if (!response.headersSent) response.writeHead(500); response.end(String(error)); });
  });
  await new Promise<void>((resolveListen, reject) => { http.once('error', reject); http.listen(0, '127.0.0.1', resolveListen); });
  const address = http.address(); assert.ok(address && typeof address === 'object');
  const registry = new McpRegistry(5000, async () => 'test-token', undefined, fixtureAuthorization);
  const statuses: string[] = [];
  try {
    await registry.connect({ [mode]: { ...(mode === 'sse' ? { type: mode } : {}), url: `http://127.0.0.1:${address.port}/mcp`, headers: { Authorization: 'Bearer ${secret:token}' } } },
      new AbortController().signal, (_, status) => statuses.push(status));
    assert.equal(registry.definitions.length, 1, statuses.join('; '));
    const result = await registry.call(toolAlias(mode, 'echo'), { value: 'works' }, new AbortController().signal);
    assert.equal(result.text, 'Remote works'); assert.ok(authHeaders.length >= 3); assert.ok(authHeaders.every(header => header === 'Bearer test-token'));
  } finally {
    await registry.close(); await mcp.close(); http.closeAllConnections();
    await new Promise<void>(resolveClose => http.close(() => resolveClose()));
  }
});

test('Failed MCP connections are visible, disabled servers do not expose tools, and tool names avoid collisions', async () => {
  const registry = new McpRegistry(1000, async () => undefined, undefined, fixtureAuthorization);
  const statuses: string[] = [];
  try {
    await registry.connect([{ id: 'disabled', enabled: false, transport: 'stdio', command: 'invalid' },
      { id: 'missing', transport: 'stdio', command: '${secret:missing}' }], new AbortController().signal, (_, status) => statuses.push(status));
    assert.equal(registry.definitions.length, 0); assert.match(statuses.at(-1)!, /Missing secret/);
    assert.notEqual(toolAlias('one', 'a.b'), toolAlias('one', 'a_b'));
    assert.match(toolAlias('one', '長い tool/name'), /^[A-Za-z0-9_-]{1,64}$/);
    assert.throws(() => validateServers([{ id: 'x', transport: 'stdio', command: 'node' }, { id: 'x', transport: 'http', url: 'http://localhost' }]), /Duplicate/);
    assert.throws(() => validateServers([{ id: 'x', transport: 'http', url: 'file:///private' }]), /Invalid HTTP/);
  } finally { await registry.close(); }
});

test('Stop aborts an SSE connection that never announces its message endpoint', { timeout: 3000 }, async () => {
  const controller = new AbortController();
  const http = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' }); response.write(': connected\n\n');
    setTimeout(() => controller.abort(), 10);
  });
  await new Promise<void>(resolveListen => http.listen(0, '127.0.0.1', resolveListen));
  const address = http.address(); assert.ok(address && typeof address === 'object');
  const registry = new McpRegistry(30000, async () => undefined, undefined, fixtureAuthorization);
  try {
    await assert.rejects(registry.connect([{ id: 'stalled', transport: 'sse', url: `http://127.0.0.1:${address.port}/sse` }], controller.signal, () => undefined), /abort/i);
  } finally { await registry.close(); http.closeAllConnections(); await new Promise<void>(resolveClose => http.close(() => resolveClose())); }
});
