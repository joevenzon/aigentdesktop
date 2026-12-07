import { createHash, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { CallToolResult, CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { compileToolSchema } from './schema';
import { snapshotArguments } from './tools';
import { CallObserver, PermissionError, ToolAuthorizer, serverFingerprint } from './approvals';
import { canonicalJson, requestHash } from './permissions';
import { validateImages } from './images';
import { errorText, JsonRecord, McpServerConfig, McpServers, ToolDefinition, ToolRegistry, ToolResult } from './types';

function withSignal<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new Error('Operation aborted.'));
    signal.addEventListener('abort', abort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
  });
}

export function toolAlias(serverId: string, name: string): string {
  const stem = `${serverId}_${name}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 42);
  return `${stem}_${createHash('sha256').update(`${serverId}\0${name}`).digest('hex').slice(0, 16)}`;
}
export function validateServers(raw: unknown): McpServerConfig[] {
  const isObject = (value: unknown): value is JsonRecord => !!value && typeof value === 'object' && !Array.isArray(value);
  if (isObject(raw) && Object.hasOwn(raw, 'mcpServers')) {
    if (Object.keys(raw).length !== 1) throw new Error('MCP configuration must contain only mcpServers.');
    raw = raw.mcpServers;
    if (!isObject(raw)) throw new Error('mcpServers must be an object keyed by server name.');
  }
  if (isObject(raw)) {
    raw = Object.entries(raw).map(([id, config]) => {
      if (!isObject(config)) throw new Error(`Invalid configuration for MCP server ${id}.`);
      const allowed = ['enabled', 'type', 'command', 'args', 'cwd', 'env', 'url', 'headers'];
      if (Object.keys(config).some(key => !allowed.includes(key))) throw new Error(`Unknown setting in MCP server ${id}.`);
      if (config.command !== undefined && config.url !== undefined) throw new Error(`MCP server ${id} must specify either command or url.`);
      const { type, ...values } = config;
      return { ...values, id, transport: type ?? (config.command !== undefined ? 'stdio' : 'http') };
    });
  }
  if (!Array.isArray(raw)) throw new Error('MCP configuration must be an object with mcpServers keyed by server name.');
  if (raw.length > 50) throw new Error('Configure up to 50 MCP servers.');
  const ids = new Set<string>();
  for (const server of raw) {
    if (!server || typeof server !== 'object' || typeof server.id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(server.id)) {
      throw new Error('Each MCP server needs an id containing letters, numbers, underscores, or hyphens.');
    }
    if (ids.has(server.id)) throw new Error(`Duplicate MCP server id: ${server.id}`);
    ids.add(server.id);
    const allowed = ['id', 'enabled', 'transport', 'command', 'args', 'cwd', 'env', 'url', 'headers'];
    if (Object.keys(server).some(key => !allowed.includes(key))) throw new Error(`Unknown setting in MCP server ${server.id}.`);
    if (server.enabled !== undefined && typeof server.enabled !== 'boolean') throw new Error(`Invalid enabled flag for ${server.id}.`);
    if (server.transport === 'stdio') {
      if (typeof server.command !== 'string' || !server.command.trim()) throw new Error(`MCP server ${server.id} needs a command.`);
      if (server.args !== undefined && (!Array.isArray(server.args) || server.args.some((arg: unknown) => typeof arg !== 'string'))) throw new Error(`Invalid args for ${server.id}.`);
      if (server.cwd !== undefined && typeof server.cwd !== 'string') throw new Error(`Invalid cwd for ${server.id}.`);
    } else if (server.transport === 'http' || server.transport === 'sse') {
      let url: URL;
      try { url = new URL(server.url); } catch { throw new Error(`MCP server ${server.id} needs a valid URL.`); }
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error(`Invalid HTTP(S) URL for ${server.id}.`);
    } else throw new Error(`Invalid transport for ${server.id}.`);
    for (const field of ['env', 'headers']) {
      if (server[field] !== undefined && (!server[field] || Array.isArray(server[field]) || typeof server[field] !== 'object'
        || Object.values(server[field]).some(value => typeof value !== 'string'))) throw new Error(`Invalid ${field} for ${server.id}.`);
    }
  }
  return structuredClone(raw);
}

export function normalizeServers(raw: unknown): McpServers {
  return Object.fromEntries(validateServers(raw).map(({ id, transport, ...config }) =>
    [id, { ...config, ...(transport === 'stdio' ? {} : { type: transport }) }]));
}

export class McpRegistry implements ToolRegistry {
  definitions: ToolDefinition[] = [];

  /** Lists original command names grouped by server, keeping aliases as stable selection identities. */
  get catalog() {
    return this.definitions.map(tool => {
      const route = this.routes.get(tool.name)!;
      return { name: tool.name, label: route.originalName, group: `MCP / ${route.serverId}`, description: route.description };
    });
  }

  private clients: Client[] = [];
  private routes = new Map<string, { client: Client; originalName: string; serverId: string;
    server: McpServerConfig; description: string; inputSchema: JsonRecord;
    schemaFingerprint: string; validate: (args: JsonRecord) => void }>();
  constructor(private timeoutMs: number, private getSecret: (name: string) => Promise<string | undefined>,
    private workspaceFolder?: string, private authorizer?: ToolAuthorizer, private workspaceIdentity = workspaceFolder ?? '(no workspace folder)') {}

  async connect(servers: McpServers | McpServerConfig[], signal: AbortSignal,
    onStatus: (id: string, status: string) => void): Promise<void> {
    for (const server of validateServers(servers).filter(server => server.enabled !== false)) {
      signal.throwIfAborted();
      try {
        if (!this.authorizer) throw new PermissionError('permission_denied', 'MCP requires host authorization.');
        onStatus(server.id, 'Checking server acceptance…');
        await this.authorizer.acceptServer(server, signal);
      } catch (error) {
        onStatus(server.id, `Unavailable: ${errorText(error)}`);
        if (signal.aborted) signal.throwIfAborted();
        continue;
      }
      const client = new Client({ name: 'aigent-chat', version: '0.1.2' }, { capabilities: {} });
      this.clients.push(client);
      onStatus(server.id, 'Connecting…');
      let transport: Transport | undefined;
      const abort = () => { void client.close().catch(() => undefined); void transport?.close().catch(() => undefined); };
      const connectSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.min(this.timeoutMs, 30000))]);
      connectSignal.addEventListener('abort', abort, { once: true });
      try {
        transport = await this.transport(server);
        connectSignal.throwIfAborted();
        this.authorizer!.checkServer(server);
        // The SDK's initialization timeout starts after transport.start(). Bound startup as well,
        // including SSE connections which open successfully but never announce an endpoint.
        await withSignal(client.connect(transport, { timeout: Math.min(this.timeoutMs, 30000), signal: connectSignal }), connectSignal);
        const definitions: ToolDefinition[] = [];
        let cursor: string | undefined;
        const cursors = new Set<string>();
        do {
          const list = await client.listTools(cursor ? { cursor } : undefined, { signal: connectSignal, timeout: 30000 });
          for (const tool of list.tools) {
            const name = toolAlias(server.id, tool.name);
            if (this.routes.has(name)) throw new Error(`Duplicate MCP tool name: ${tool.name}`);
            definitions.push({ name, description: `[MCP ${server.id} / ${tool.name}] ${tool.description ?? ''}`, parameters: tool.inputSchema });
            // Compile per route: schema $id collisions on unrelated servers cannot reuse validators.
            const schema = JSON.parse(canonicalJson(tool.inputSchema));
            const validate = compileToolSchema(schema);
            this.routes.set(name, { client, originalName: tool.name, serverId: server.id, server,
              description: tool.description ?? '', inputSchema: schema, schemaFingerprint: requestHash(schema), validate });
          }
          cursor = list.nextCursor;
          if (cursor && cursors.has(cursor)) throw new Error('Server repeated a tools pagination cursor.');
          if (cursor) cursors.add(cursor);
        } while (cursor);
        this.definitions.push(...definitions);
        onStatus(server.id, `${definitions.length} tools ready`);
      } catch (error) {
        for (const [name, route] of this.routes) if (route.client === client) this.routes.delete(name);
        await client.close().catch(() => undefined);
        await transport?.close().catch(() => undefined);
        onStatus(server.id, `Unavailable: ${errorText(error)}`);
        if (signal.aborted) signal.throwIfAborted();
      } finally { connectSignal.removeEventListener('abort', abort); }
    }
  }

  async call(name: string, args: JsonRecord, signal: AbortSignal, observer?: CallObserver): Promise<ToolResult> {
    signal.throwIfAborted();
    const route = this.routes.get(name);
    if (!route) throw new Error(`Unknown MCP tool: ${name}`);
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments must be a JSON object.');
    // Matching, UI, and dispatch share one immutable snapshot, without defaults or coercion.
    const snapshot = snapshotArguments(args);
    route.validate(snapshot);
    if (!this.authorizer) throw new PermissionError('permission_denied', 'MCP requires host authorization.');
    const authorization = await this.authorizer.authorize({ serverId: route.serverId, toolName: route.originalName,
      serverFingerprint: serverFingerprint(route.server, this.workspaceIdentity), schemaFingerprint: route.schemaFingerprint,
      arguments: snapshot, description: route.description, inputSchema: route.inputSchema }, signal, observer);
    observer?.dispatched?.();
    // No asynchronous work may appear between this check and the one outbound tools/call.
    authorization.check();
    if (this.routes.get(name) !== route) throw new PermissionError('permission_cancelled', 'MCP route changed before dispatch.');
    const result = await route.client.callTool({ name: route.originalName, arguments: snapshot },
      CallToolResultSchema, { signal, timeout: this.timeoutMs }) as CallToolResult;
    const text: string[] = [];
    const images = [];
    for (const content of result.content) {
      if (content.type === 'text') text.push(content.text);
      else if (content.type === 'image') {
        images.push(...validateImages([{ id: randomUUID(), name: `${route.originalName} result`, dataUrl: `data:${content.mimeType};base64,${content.data}` }]));
      } else if (content.type === 'resource' && 'text' in content.resource) text.push(content.resource.text);
      else text.push(JSON.stringify(content));
    }
    if (result.structuredContent) text.push(JSON.stringify(result.structuredContent));
    return { text: text.join('\n') || (images.length ? 'Image result' : 'Tool completed without text output.'), images, isError: result.isError === true };
  }

  async close(): Promise<void> {
    await Promise.allSettled(this.clients.map(client => client.close()));
    this.clients = []; this.routes.clear(); this.definitions = [];
  }

  private async resolve(value: string): Promise<string> {
    let resolved = value.replace(/\$\{workspaceFolder\}/g, () => {
      if (!this.workspaceFolder) throw new Error('No workspace folder is open.');
      return this.workspaceFolder;
    });
    const references = [...resolved.matchAll(/\$\{(env|secret):([^}]+)\}/g)];
    for (const ref of references) {
      const replacement = ref[1] === 'env' ? process.env[ref[2]!] : await this.getSecret(ref[2]!);
      if (replacement === undefined) throw new Error(`Missing ${ref[1]} value: ${ref[2]}`);
      resolved = resolved.replace(ref[0], () => replacement);
    }
    return resolved;
  }
  private async dictionary(values?: Record<string, string>): Promise<Record<string, string>> {
    return Object.fromEntries(await Promise.all(Object.entries(values ?? {}).map(async ([key, value]) => [key, await this.resolve(value)])));
  }
  private async transport(server: McpServerConfig): Promise<Transport> {
    if (server.transport === 'stdio') return new StdioClientTransport({ command: await this.resolve(server.command!),
      args: await Promise.all((server.args ?? []).map(arg => this.resolve(arg))),
      cwd: server.cwd ? await this.resolve(server.cwd) : this.workspaceFolder,
      env: { ...getDefaultEnvironment(), ...await this.dictionary(server.env) }, stderr: 'ignore' });
    const url = new URL(await this.resolve(server.url!));
    const headers = await this.dictionary(server.headers);
    if (server.transport === 'http') return new StreamableHTTPClientTransport(url, { requestInit: { headers } });
    // The SDK applies requestInit headers to both the SSE GET and message POST.
    return new SSEClientTransport(url, { requestInit: { headers } });
  }
}
