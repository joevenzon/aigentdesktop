import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ApprovalManager, AuthorizationState, serverFingerprint } from '../src/approvals';
import { PermissionEngine, policyRevision } from '../src/permissions';
import { McpRegistry, toolAlias } from '../src/mcp';
import { conversationContext, McpServerConfig } from '../src/types';
import { ApiClient, requestBody } from '../src/api';
import { newTurn, runAgent } from '../src/agent';
import { createSession, SessionStore } from '../src/store';
import { outputMessage, turnSettings } from './helpers';

async function fixture(policy: unknown = 'ask', accept = true) {
  const directory = await mkdtemp(join(tmpdir(), 'aigent-permission-'));
  const log = join(directory, 'calls.jsonl');
  const workspace = process.cwd();
  const server: McpServerConfig = {
    id: 'fixture', transport: 'stdio', command: process.execPath,
    args: [resolve('test/fixtures/mcp-server.mjs')], env: { TEST_MCP_CALL_LOG: log }
  };
  const fingerprint = serverFingerprint(server, workspace);
  let state: AuthorizationState;
  const setPolicy = (value: unknown) => {
    const layers = [{ source: 'User', value }];
    state = {
      engine: new PermissionEngine(layers), revision: policyRevision(layers), workspace,
      servers: new Map([['fixture', fingerprint]])
    };
  };
  setPolicy(policy);
  const manager = new ApprovalManager(() => state, () => undefined, () => undefined, accept ? [fingerprint] : []);
  const registries: McpRegistry[] = [];
  const registry = (chat = 'chat', turn = 'turn') => {
    const result = new McpRegistry(1000, async () => undefined, workspace,
      manager.forTurn(chat, turn, () => 'normal'), workspace);
    registries.push(result); return result;
  };
  const count = async () => {
    try { return (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).length; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0; throw error; }
  };
  return {
    manager, registry, setPolicy, state: () => state, directory, server, count,
    connect: (registry: McpRegistry, signal = new AbortController().signal) => registry.connect([server], signal, () => undefined),
    close: async () => { manager.dispose(); await Promise.all(registries.map(registry => registry.close())); await rm(directory, { recursive: true, force: true }); }
  };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise(resolveWait => setTimeout(resolveWait, 5));
  }
  assert.fail('Timed out waiting for the host approval.');
}

test('The real MCP dispatch boundary makes zero calls for denied, rejected, cancelled, and invalid input', async () => {
  for (const behavior of ['deny', 'reject', 'cancel', 'invalid']) {
    const h = await fixture(behavior === 'deny' ? { 'fixture/echo': 'deny' } : 'ask');
    const registry = h.registry(), controller = new AbortController();
    try {
      await h.connect(registry);
      const pending = registry.call(toolAlias('fixture', 'echo'), { value: behavior === 'invalid' ? 42 : 'hello' }, controller.signal);
      if (behavior === 'reject') h.manager.reply('chat', h.manager.cards[0]!.id, 'reject');
      if (behavior === 'cancel') controller.abort();
      await assert.rejects(pending);
      assert.equal(await h.count(), 0, behavior);
      assert.equal(h.manager.cards.length, 0);
    } finally { await h.close(); }
  }
});

test('Allow once dispatches exactly once after a long approval wait; mutation cannot change approved arguments', async () => {
  const h = await fixture(), registry = h.registry();
  try {
    await h.connect(registry);
    const args = { value: 'approved' };
    const pending = registry.call(toolAlias('fixture', 'echo'), args, new AbortController().signal);
    args.value = 'mutated after request';
    await new Promise(resolveWait => setTimeout(resolveWait, 1100));
    assert.equal(await h.count(), 0);
    assert.equal(h.manager.cards[0]!.arguments.value, 'approved');
    assert.equal(Object.isFrozen(h.manager.cards[0]!.arguments), true);
    h.manager.reply('chat', h.manager.cards[0]!.id, 'once');
    assert.equal((await pending).text, 'approved'); assert.equal(await h.count(), 1);
  } finally { await h.close(); }
});

test('Policy, server, and workspace changes while a real MCP call awaits approval cannot cause dispatch', async () => {
  for (const change of ['policy', 'server', 'workspace']) {
    const h = await fixture(), registry = h.registry();
    try {
      await h.connect(registry);
      const pending = registry.call(toolAlias('fixture', 'echo'), { value: 'hello' }, new AbortController().signal);
      const id = h.manager.cards[0]!.id;
      if (change === 'policy') h.setPolicy('deny');
      if (change === 'server') h.state().servers.set('fixture', 'new');
      if (change === 'workspace') h.state().workspace = 'new';
      h.manager.reply('chat', id, 'once');
      await assert.rejects(pending); assert.equal(await h.count(), 0);
    } finally { await h.close(); }
  }
});

test('Exact grants survive MCP connection recreation across turns and remain isolated from forks', async () => {
  const h = await fixture(), first = h.registry();
  try {
    await h.connect(first);
    const pending = first.call(toolAlias('fixture', 'echo'), { value: 'same' }, new AbortController().signal);
    h.manager.reply('chat', h.manager.cards[0]!.id, 'chat'); await pending; await first.close();
    const second = h.registry('chat', 'next'); await h.connect(second);
    await second.call(toolAlias('fixture', 'echo'), { value: 'same' }, new AbortController().signal);
    assert.equal(h.manager.cards.length, 0); assert.equal(await h.count(), 2);
    const fork = h.registry('fork', 'fork-turn'); await h.connect(fork);
    const blocked = fork.call(toolAlias('fixture', 'echo'), { value: 'same' }, new AbortController().signal);
    assert.equal(h.manager.cards[0]!.chatId, 'fork'); h.manager.closeChat('fork');
    await assert.rejects(blocked); assert.equal(await h.count(), 2);
  } finally { await h.close(); }
});

test('Startup acceptance is independent from tool policy, and unaccepted servers never expose tools', async () => {
  const h = await fixture('allow', false), registry = h.registry();
  try {
    h.manager.setMode('chat', 'always');
    const connecting = h.connect(registry);
    assert.equal(h.manager.cards[0]!.kind, 'server'); assert.equal(registry.definitions.length, 0);
    h.manager.reply('chat', h.manager.cards[0]!.id, 'reject'); await connecting;
    assert.equal(registry.definitions.length, 0);
    assert.equal(await h.count(), 0);
    const noHost = new McpRegistry(1000, async () => undefined);
    await h.connect(noHost); assert.equal(noHost.definitions.length, 0); await noHost.close();
  } finally { await h.close(); }
});

test('A policy denying every tool skips server startup without an acceptance prompt', async () => {
  const h = await fixture('deny', false), registry = h.registry();
  try {
    await h.connect(registry);
    assert.equal(registry.definitions.length, 0);
    assert.equal(h.manager.cards.length, 0);
    assert.equal(await h.count(), 0);
  } finally { await h.close(); }
});

for (const apiMode of ['responses', 'chatCompletions'] as const) {
  for (const behavior of ['denied', 'rejected', 'cancelled'] as const) test(`${apiMode}: ${behavior} MCP calls preserve paired replay outputs`, async () => {
    const h = await fixture(behavior === 'denied' ? { 'fixture/echo': 'deny' } : 'ask'), registry = h.registry();
    const controller = new AbortController();
    const session = createSession(), turn = newTurn('Use a tool', []); session.turns.push(turn);
    const alias = toolAlias('fixture', 'echo');
    let requests = 0;
    const fetcher: typeof fetch = async (_url, init) => {
      const body = JSON.parse(init!.body as string);
      const first = requests++ === 0;
      if (!first) {
        if (apiMode === 'responses') assert.ok(body.input.some((item: any) => item.type === 'function_call_output' && item.output.includes(`permission_${behavior}`)));
        else assert.ok(body.messages.some((item: any) => item.role === 'tool' && item.content.includes(`permission_${behavior}`)));
      }
      return new Response(JSON.stringify(apiMode === 'responses'
        ? { status: 'completed', output: first ? [{ type: 'function_call', call_id: 'call1', name: alias, arguments: '{"value":"hello"}' }] : [outputMessage('Done')] }
        : { choices: [{ message: first ? { role: 'assistant', tool_calls: [{ id: 'call1', type: 'function', function: { name: alias, arguments: '{"value":"hello"}' } }] } : { role: 'assistant', content: 'Done' } }] }),
        { headers: { 'content-type': 'application/json' } });
    };
    try {
      await h.connect(registry);
      const running = runAgent(session, turn, new ApiClient({ ...turnSettings, apiMode }, '', fetcher), registry, 3,
        controller.signal, () => undefined);
      if (behavior !== 'denied') {
        await waitFor(() => h.manager.cards.length > 0);
        const store = new SessionStore(join(h.directory, 'sessions')); await store.save(session);
        const recovered = await store.load(session.id);
        assert.equal(recovered.turns[0]!.parts.find(part => part.kind === 'tool')!.status, 'cancelled');
        assert.equal(recovered.turns[0]!.context.filter(item => item.type === 'function_call_output').length, 1);
        if (behavior === 'cancelled') controller.abort();
        else h.manager.reply('chat', h.manager.cards[0]!.id, 'reject');
      }
      await running;
      assert.equal(turn.status, behavior === 'cancelled' ? 'stopped' : 'complete');
      assert.equal(requests, behavior === 'cancelled' ? 1 : 2); assert.equal(await h.count(), 0);
      assert.equal(turn.parts.find(part => part.kind === 'tool')!.status, behavior);
      assert.equal(turn.parts.find(part => part.kind === 'tool')!.startedAt, undefined);
      const replay = requestBody({ ...turnSettings, apiMode }, conversationContext(session), []);
      if (apiMode === 'responses') {
        assert.equal(replay.input.filter((item: any) => item.type === 'function_call').length, 1);
        assert.equal(replay.input.filter((item: any) => item.type === 'function_call_output').length, 1);
      } else {
        assert.equal(replay.messages.filter((item: any) => item.tool_calls).length, 1);
        assert.equal(replay.messages.filter((item: any) => item.role === 'tool').length, 1);
      }
    } finally { await h.close(); }
  });
}

test('Real dispatch pauses before the third identical always call, then continues exactly once', async () => {
  const h = await fixture(), registry = h.registry();
  try {
    await h.connect(registry); h.manager.setMode('chat', 'always');
    const call = () => registry.call(toolAlias('fixture', 'echo'), { value: 'same' }, new AbortController().signal);
    await call(); await call();
    const third = call();
    assert.equal(h.manager.cards[0]!.kind, 'repeat'); assert.equal(await h.count(), 2);
    h.manager.reply('chat', h.manager.cards[0]!.id, 'continue');
    await third; assert.equal(await h.count(), 3);
  } finally { await h.close(); }
});
