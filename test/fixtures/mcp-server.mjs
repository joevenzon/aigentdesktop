// External MCP fixture; it is never shipped or offered as a built-in tool.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { appendFile } from 'node:fs/promises';
const server = new Server({ name: 'test-external-server', version: '1.0.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async request => {
  if (!request.params?.cursor) return { tools: [{ name: 'echo', description: 'Echo a value', inputSchema: { type: 'object', properties: { value: { type: 'string' } } } }], nextCursor: 'page2' };
  return { tools: [{ name: 'secret-check', description: 'Check secret interpolation', inputSchema: { type: 'object', properties: {} } }] };
});
server.setRequestHandler(CallToolRequestSchema, async request => {
  if (process.env.TEST_MCP_CALL_LOG) await appendFile(process.env.TEST_MCP_CALL_LOG, JSON.stringify(request.params) + '\n');
  return { content: [{ type: 'text', text: request.params.name === 'secret-check'
    ? `${process.env.TEST_MCP_SECRET}:${process.env.TEST_MCP_ENV}` : String(request.params.arguments?.value) }] };
});
await server.connect(new StdioServerTransport());
