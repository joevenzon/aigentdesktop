import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newTurn, runAgent } from '../src/agent';
import { createSession, forkSession } from '../src/store';
import { CompositeToolRegistry, SelectedToolRegistry, validateToolSelection } from '../src/tools';
import { ToolRegistry } from '../src/types';
import { outputMessage } from './helpers';

/** Creates a catalog containing both tool sources so filtering exercises a shared dispatch boundary. */
function fixture() {
  const calls: string[] = [];
  const registry: ToolRegistry = {
    definitions: ['bash', 'server_read', 'server_write'].map(name => ({ name, description: name, parameters: {} })),
    async call(name) { calls.push(name); return { text: 'OK', images: [], isError: false }; }
  };
  return { calls, registry: new CompositeToolRegistry([registry]) };
}

test('Turn selections validate, default to all, and reject disabled dispatch before reaching the owner', async () => {
  assert.equal(validateToolSelection(undefined), undefined);
  assert.deepEqual(validateToolSelection(['bash', 'bash']), ['bash']);
  for (const value of [null, false, {}, 'bash', [null], ['bad/name'], [''], Array(10001).fill('bash')]) {
    assert.throws(() => validateToolSelection(value), /Tool selection/);
  }

  const { calls, registry } = fixture(), signal = new AbortController().signal;
  const selection = new SelectedToolRegistry(registry);
  assert.equal(selection.definitions.length, 3);
  selection.setSelection(['bash', 'server_read']);
  assert.deepEqual(selection.definitions.map(tool => tool.name), ['bash', 'server_read']);
  await selection.call('server_read', {}, signal);
  await assert.rejects(selection.call('server_write', {}, signal), /switched off/);
  await assert.rejects(selection.call('unknown', {}, signal), /unavailable/);
  assert.deepEqual(calls, ['server_read']);

  selection.setSelection([]);
  assert.deepEqual(selection.definitions, []);
  assert.equal(selection.catalog.length, 3);
  await assert.rejects(selection.call('bash', {}, signal), /switched off/);
});

test('Turning a tool off cancels its pending call without cancelling other tools or the turn', async () => {
  const { registry } = fixture(), signal = new AbortController().signal;
  const signals = new Map<string, AbortSignal>();
  registry.call = async (name, _args, callSignal) => {
    signals.set(name, callSignal);
    await new Promise<void>((resolve, reject) => {
      callSignal.addEventListener('abort', () => reject(callSignal.reason), { once: true });
      if (name === 'server_read') resolve();
    });
    return { text: 'OK', images: [], isError: false };
  };
  const selection = new SelectedToolRegistry(registry);
  const running = selection.call('bash', {}, signal);
  const rejected = assert.rejects(running, /switched off/);
  await selection.call('server_read', {}, signal);
  selection.setSelection(['server_read']);
  await rejected;
  assert.equal(signals.get('bash')!.aborted, true);
  assert.equal(signals.get('server_read')!.aborted, false);
  assert.equal(signal.aborted, false);

  selection.setSelection(undefined);
  assert.equal(selection.definitions.length, 3);
});

test('Agent rejects calls excluded from the turn and sends the updated catalog on subsequent model requests', async () => {
  const { calls, registry } = fixture();
  const session = createSession(), turn = newTurn('Read only', []);
  session.turns.push(turn);
  const selected = new SelectedToolRegistry(registry, ['server_read']);
  let requests = 0;
  await runAgent(session, turn, { async respond(input, tools) {
    assert.deepEqual(tools.map(tool => tool.name), requests ? [] : ['server_read']);
    if (requests++) {
      assert.match(input.find(item => item.type === 'function_call_output')!.output, /permission_denied/);
      return { items: [outputMessage('Done')] };
    }

    selected.setSelection([]);
    return { items: [{ type: 'function_call', name: 'server_write', call_id: 'blocked', arguments: '{}' }] };
  } }, selected, 2, new AbortController().signal, () => undefined);
  assert.equal(turn.status, 'complete');
  assert.deepEqual(calls, []);
  assert.equal(turn.parts.find(part => part.kind === 'tool')!.status, 'denied');
});

test('Forks copy the selected turn allowlist without sharing mutable arrays', () => {
  const source = createSession(), turn = newTurn('Run', []);
  turn.enabledTools = ['server_read']; source.turns.push(turn);
  const { draft } = forkSession(source, turn.id);
  assert.deepEqual(draft.enabledTools, ['server_read']);
  draft.enabledTools!.push('bash');
  assert.deepEqual(turn.enabledTools, ['server_read']);

  turn.enabledTools = [];
  assert.deepEqual(forkSession(source, turn.id).draft.enabledTools, []);
  delete turn.enabledTools;
  assert.equal(forkSession(source, turn.id).draft.enabledTools, undefined);
});
