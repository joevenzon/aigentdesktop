import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newTurn, runAgent } from '../src/agent';
import { createSession, forkSession } from '../src/store';
import { ContextItem, ModelClient, ModelReply, ToolRegistry, conversationContext } from '../src/types';
import { outputMessage, png } from './helpers';
import { turnSettings } from './helpers';
import { requestBody } from '../src/api';
import { DEFAULT_MAX_TOOL_RESULT_CHARS } from '../src/tool-results';

test('Tool text limits reach both API formats, saved context, and the tool display while preserving images and status', async () => {
  for (const apiMode of ['responses', 'chatCompletions'] as const) {
    for (const images of [[], [{ id: 'image', name: 'pixel', dataUrl: png }]]) {
      const session = createSession(), turn = newTurn('Run', []); session.turns.push(turn);
      let requests = 0;
      const model: ModelClient = { async respond(input) {
        if (!requests++) return { items: [{ type: 'function_call', call_id: 'limited', name: 'tool', arguments: '{}' }] };
        const output = input.find(item => item.type === 'function_call_output')!.output;
        const text = images.length ? output[0].text : output;
        assert.ok(text.startsWith('abc\n\n[Tool result truncated:'));
        assert.match(text, /3 characters omitted/);
        assert.ok(!text.includes('abcdef'));
        if (images.length) assert.equal(output[1].image_url, png);
        const body = requestBody({ ...turnSettings, apiMode }, input, []);
        const wireOutput = apiMode === 'responses' ? body.input.find((item: ContextItem) => item.type === 'function_call_output').output
          : body.messages.find((item: ContextItem) => item.role === 'tool').content;
        assert.match(typeof wireOutput === 'string' ? wireOutput : wireOutput[0].text, /Tool result truncated/);
        return { items: [outputMessage('Done')] };
      } };
      await runAgent(session, turn, model, { definitions: [], async call() {
        return { text: 'abcdef', images, isError: true };
      } }, 2, new AbortController().signal, () => undefined, 3);
      assert.equal(turn.status, 'complete');
      const part = turn.parts.find(part => part.kind === 'tool')!;
      assert.match(part.result!, /Tool result truncated/); assert.equal(part.status, 'error');
      assert.deepEqual(part.images, images);
      assert.deepEqual(conversationContext(JSON.parse(JSON.stringify(session))), conversationContext(session));
    }
  }
});

test('Agent applies the default text limit and supports disabling it', async () => {
  const text = 'x'.repeat(DEFAULT_MAX_TOOL_RESULT_CHARS + 1);
  for (const limit of [undefined, 0]) {
    const session = createSession(), turn = newTurn('Run', []); session.turns.push(turn);
    let requests = 0;
    const model: ModelClient = { async respond() {
      return { items: requests++ ? [outputMessage('Done')]
        : [{ type: 'function_call', call_id: 'default', name: 'tool', arguments: '{}' }] };
    } };
    await runAgent(session, turn, model, { definitions: [], async call() {
      return { text, images: [], isError: false };
    } }, 2, new AbortController().signal, () => undefined, limit);
    const output = turn.context.find(item => item.type === 'function_call_output')!.output;
    if (limit === 0) assert.equal(output, text);
    else { assert.match(output, /Tool result truncated/); assert.ok(!output.includes(text)); }
  }
});

test('Thrown tool errors also respect the configured text limit and allow recovery', async () => {
  const session = createSession(), turn = newTurn('Run', []); session.turns.push(turn);
  let requests = 0;
  const model: ModelClient = { async respond() {
    return { items: requests++ ? [outputMessage('Recovered')]
      : [{ type: 'function_call', call_id: 'error', name: 'tool', arguments: '{}' }] };
  } };
  await runAgent(session, turn, model, { definitions: [], async call() {
    throw new Error('Large error details');
  } }, 2, new AbortController().signal, () => undefined, 12);
  const output = turn.context.find(item => item.type === 'function_call_output')!.output;
  assert.ok(output.startsWith('Tool error: \n\n[Tool result truncated:'));
  assert.equal(turn.status, 'complete');
});

test('Assistant timestamps record the first response and stay fixed through completion', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  for (const mode of ['stream', 'reply', 'error']) {
    t.mock.timers.setTime(1000);
    const session = createSession(), turn = newTurn('Hello', []); session.turns.push(turn);
    const model: ModelClient = { async respond(_input, _tools, _signal, onDelta) {
      t.mock.timers.setTime(2000);
      if (mode === 'error') throw new Error('Model failed');
      if (mode === 'stream') {
        onDelta({ kind: 'reasoning', key: 'r', text: 'Thinking' });
        t.mock.timers.setTime(3000);
        onDelta({ kind: 'text', key: 'text', text: 'Hello' });
      }
      return { items: [outputMessage('Hello')] };
    } };
    await runAgent(session, turn, model, { definitions: [], async call() { throw new Error('Unexpected tool'); } },
      1, new AbortController().signal, () => undefined);
    assert.equal(turn.createdAt, new Date(1000).toISOString());
    assert.equal(turn.assistantCreatedAt, new Date(2000).toISOString());
  }
});

test('Reasoning timing stops at its stream boundary and tool timing excludes queued time', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const session = createSession(), turn = newTurn('Run', []); session.turns.push(turn);
  let requests = 0, calls = 0;
  const model: ModelClient = { async respond(_input, _tools, _signal, onDelta) {
    if (requests++) return { items: [outputMessage('Done')] };
    now = 2000; onDelta({ kind: 'reasoning', key: 'rs', text: 'Plan' });
    now = 8000; onDelta({ kind: 'reasoning', key: 'rs', text: '', done: true });
    now = 15000; onDelta({ kind: 'text', key: 'answer', text: 'Using tools.' });
    now = 20000;
    return { items: [{ type: 'reasoning', id: 'rs', content: [{ text: 'Plan' }] }, outputMessage('Using tools.'),
      ...[1, 2].map(id => ({ type: 'function_call', call_id: String(id), name: 'tool', arguments: '{}' }))] };
  } };
  const registry: ToolRegistry = { definitions: [], async call(_name, _args, _signal, observer) {
    observer?.dispatched?.();
    const parts = turn.parts.filter(part => part.kind === 'tool');
    if (!calls++) { assert.equal(parts[1]!.status, 'queued'); assert.equal(parts[1]!.startedAt, undefined); }
    now += 6000; return { text: 'OK', images: [], isError: false };
  } };
  await runAgent(session, turn, model, registry, 3, new AbortController().signal, () => undefined);
  const reasoning = turn.parts.find(part => part.kind === 'reasoning')!;
  assert.equal(reasoning.startedAt, 2000); assert.equal(reasoning.endedAt, 8000);
  const tools = turn.parts.filter(part => part.kind === 'tool');
  assert.deepEqual(tools.map(part => [part.startedAt, part.endedAt]), [[20000, 26000], [26000, 32000]]);
});

test('Interrupted thinking freezes its elapsed time', async t => {
  let now = 1000; t.mock.method(Date, 'now', () => now);
  const session = createSession(), turn = newTurn('Run', []), controller = new AbortController(); session.turns.push(turn);
  const model: ModelClient = { async respond(_input, _tools, _signal, onDelta) {
    onDelta({ kind: 'reasoning', key: 'r', text: 'Plan' }); now = 7000;
    controller.abort(); throw new Error('Stopped');
  } };
  await runAgent(session, turn, model, { definitions: [], async call() { throw new Error('Unexpected tool'); } }, 1, controller.signal, () => undefined);
  const part = turn.parts.find(part => part.kind === 'reasoning')!;
  assert.equal(part.startedAt, 1000); assert.equal(part.endedAt, 7000); assert.equal(turn.status, 'stopped');
});

test('Agent performs MCP-only tools, replays reasoning, accumulates usage, and stops on final text', async () => {
  const session = createSession(), turn = newTurn('Use MCP', []); session.turns.push(turn);
  const inputs: ContextItem[][] = []; let requests = 0, calls = 0;
  const replies: ModelReply[] = [
    { items: [{ type: 'reasoning', id: 'rs', encrypted_content: 'state', summary: [{ text: 'Plan' }] }, { type: 'function_call', call_id: 'c1', name: 'mcp', arguments: '{"value":2}' }], usage: { input: 10, output: 3, reasoning: 2, cached: 0, total: 13 } },
    { items: [outputMessage('Done')], usage: { input: 20, output: 4, reasoning: 1, cached: 5, total: 24 } }
  ];
  const model: ModelClient = { async respond(input, tools, _signal, onDelta) { inputs.push(structuredClone(input)); assert.equal(tools.length, 1); onDelta({ kind: 'text', text: 'partial', key: '0' }); return replies[requests++]!; } };
  const registry: ToolRegistry = { definitions: [{ name: 'mcp', description: 'MCP tool', parameters: {} }], async call(name, args) { assert.equal(name, 'mcp'); assert.equal(args.value, 2); calls++; return { text: '4', images: [], isError: false }; } };
  let checkpoints = 0; await runAgent(session, turn, model, registry, 5, new AbortController().signal, checkpoint => { if (checkpoint !== false) checkpoints++; });
  assert.equal(calls, 1); assert.equal(requests, 2); assert.equal(turn.status, 'complete'); assert.equal(turn.usage.total, 37); assert.equal(turn.usage.reasoning, 3);
  assert.equal(inputs[1]![1]!.encrypted_content, 'state'); assert.equal(inputs[1]!.at(-1)!.output, '4'); assert.ok(checkpoints >= 3);
  assert.ok(!turn.parts.some(part => 'text' in part && part.text === 'partial'));
});

test('Cancellation returns outputs for every pending tool call without executing later tools', async () => {
  const session = createSession(), turn = newTurn('Run', []), controller = new AbortController(); session.turns.push(turn);
  let calls = 0;
  const model: ModelClient = { async respond() { return { items: [1, 2].map(id => ({ type: 'function_call', call_id: String(id), name: 'mcp', arguments: '{}' })) }; } };
  const registry: ToolRegistry = { definitions: [], async call() { calls++; controller.abort(); throw new Error('Aborted'); } };
  await runAgent(session, turn, model, registry, 5, controller.signal, () => undefined);
  assert.equal(turn.status, 'stopped'); assert.equal(calls, 1);
  assert.deepEqual(turn.context.filter(item => item.type === 'function_call_output').map(item => item.call_id), ['1', '2']);
  assert.ok(turn.context.filter(item => item.type === 'function_call_output').every(item => typeof item.output === 'string'));
});

test('Malformed arguments and unknown tools become tool errors, permitting model recovery', async () => {
  const session = createSession(), turn = newTurn('Run', []); session.turns.push(turn); let requests = 0, calls = 0;
  const model: ModelClient = { async respond() { return requests++ === 0 ? { items: [{ type: 'function_call', call_id: 'x', name: 'unknown', arguments: 'bad json' }] } : { items: [outputMessage('Recovered')] }; } };
  await runAgent(session, turn, model, { definitions: [], async call() { calls++; throw new Error('Unknown'); } }, 5, new AbortController().signal, () => undefined);
  assert.equal(calls, 0); assert.equal(turn.status, 'complete'); assert.match(turn.context.find(item => item.type === 'function_call_output')!.output, /Tool error/);
});

test('Iteration limit stops runaway agent loops while retaining valid paired outputs', async () => {
  const session = createSession(), turn = newTurn('Run', []); session.turns.push(turn); let requests = 0;
  const model: ModelClient = { async respond() { return { items: [{ type: 'function_call', call_id: `c${requests++}`, name: 'mcp', arguments: '{}' }] }; } };
  await runAgent(session, turn, model, { definitions: [], async call() { return { text: 'ok', images: [], isError: false }; } }, 2, new AbortController().signal, () => undefined);
  assert.equal(requests, 2); assert.equal(turn.status, 'error'); assert.equal(turn.context.length, 4);
});

test('Fork excludes the selected turn and all descendants; history and image drafts are independent copies', () => {
  const source = createSession();
  source.workspaceInstructions = { path: '/project/agents.md', text: 'Use SVN.' };
  source.turns = ['first', 'second', 'third'].map(text => { const turn = newTurn(text, [{ id: 'i', name: 'image', dataUrl: png }]); turn.status = 'complete'; turn.context = [outputMessage(`Answer ${text}`)]; return turn; });
  const { session, draft } = forkSession(source, source.turns[1]!.id);
  assert.equal(session.turns.length, 1); assert.equal(draft.text, 'second'); assert.notEqual(session.id, source.id);
  assert.equal(conversationContext(session).length, 3); assert.equal(session.forkedFrom?.turnId, source.turns[1]!.id);
  assert.deepEqual(session.workspaceInstructions, source.workspaceInstructions);
  assert.match(conversationContext(session)[0]!.content[0].text, /Use SVN\./);
  session.workspaceInstructions!.text = 'Edited rules';
  session.turns[0]!.text = 'edited'; draft.images[0]!.name = 'edited';
  assert.equal(source.turns[0]!.text, 'first'); assert.equal(source.turns[1]!.images[0]!.name, 'image');
  assert.equal(source.workspaceInstructions.text, 'Use SVN.');
});

test('Checkpoint tool calls are paired before execution and multimodal results survive replay', async () => {
  const session = createSession(), turn = newTurn('Run', []); session.turns.push(turn); let requests = 0;
  const model: ModelClient = { async respond(input) {
    if (requests++) {
      const output = input.find(item => item.type === 'function_call_output')!;
      assert.equal(output.output[1].type, 'input_image'); assert.equal(output.output[1].image_url, png);
      return { items: [outputMessage('Image understood')] };
    }
    return { items: [{ type: 'function_call', call_id: 'image', name: 'image', arguments: '{}' }], usage: { input: 1, output: 1, total: 2, cached: 0, reasoning: 0 } };
  } };
  await runAgent(session, turn, model, { definitions: [], async call() { return { text: 'Pixel', images: [{ id: 'image', name: 'pixel', dataUrl: png }], isError: false }; } },
    5, new AbortController().signal, checkpoint => {
      if (checkpoint !== false) {
        const calls = turn.context.filter(item => item.type === 'function_call');
        assert.ok(calls.every(call => turn.context.some(item => item.type === 'function_call_output' && item.call_id === call.call_id)));
      }
    });
  assert.equal(turn.status, 'complete'); assert.equal(turn.lastUsage, undefined); assert.equal(turn.usage.total, 2);
});

test('Incomplete model tool calls are never executed but remain paired for valid continuation', async () => {
  const session = createSession(), turn = newTurn('Run', []); session.turns.push(turn); let calls = 0;
  const model: ModelClient = { async respond() { return { items: [{ type: 'function_call', call_id: 'incomplete', name: 'tool', arguments: '{' }], incomplete: 'max_output_tokens' }; } };
  await runAgent(session, turn, model, { definitions: [], async call() { calls++; return { text: '', images: [], isError: false }; } }, 5, new AbortController().signal, () => undefined);
  assert.equal(turn.status, 'error'); assert.equal(calls, 0); assert.equal(turn.context.length, 2);
});

test('Turn activity tracks waiting, streamed text, tool call writing, and reviewer progress, then clears', async () => {
  const session = createSession(), turn = newTurn('Edit', []); session.turns.push(turn);
  const seen: string[] = [];
  const record = () => {
    const activity = turn.activity;
    if (!activity) return;
    const label = activity.kind === 'review' ? `review:${activity.toolName}:${activity.outputChars}`
      : `model:${activity.respondingAt === undefined ? 'waiting' : activity.toolKey !== undefined
        ? `tool:${activity.toolName}:${activity.toolChars}` : `text:${activity.outputChars}`}`;
    if (seen.at(-1) !== label) seen.push(label);
  };
  let requests = 0;
  const model: ModelClient = { async respond(_input, _tools, _signal, onDelta) {
    if (requests++) return { items: [outputMessage('Done')] };
    onDelta({ kind: 'text', key: 'text', text: 'Hi' });
    onDelta({ kind: 'tool', key: '0', name: 'edit', text: '' });
    onDelta({ kind: 'tool', key: '0', text: '{"a":1}' });
    return { items: [{ type: 'function_call', call_id: 'c', name: 'edit', arguments: '{"a":1}' }] };
  } };
  const registry: ToolRegistry = { definitions: [], async call(_name, _args, _signal, observer) {
    observer?.reviewing?.({ outputChars: 0 });
    observer?.reviewing?.({ respondingAt: 1, outputChars: 12 });
    observer?.reviewing?.(undefined);
    return { text: 'ok', images: [], isError: false };
  } };
  await runAgent(session, turn, model, registry, 3, new AbortController().signal, record);

  // Each stage appears in order; the reviewer stage keeps the tool name, and nothing remains afterwards.
  assert.deepEqual(seen, ['model:waiting', 'model:text:2', 'model:tool:edit:0', 'model:tool:edit:7',
    'review:edit:0', 'review:edit:12', 'model:waiting']);
  assert.equal(turn.status, 'complete');
  assert.equal(turn.activity, undefined);
});
