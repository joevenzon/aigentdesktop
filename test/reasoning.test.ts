import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reasoningDisplay, NO_REASONING_TEXT } from '../src/reasoning';
import { ApiClient } from '../src/api';
import { newTurn, runAgent } from '../src/agent';
import { createSession, SessionStore } from '../src/store';
import { ContextItem, ModelClient } from '../src/types';
import { outputMessage, turnSettings, sse } from './helpers';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

test('Reasoning uses plaintext when summary is missing or empty, and never reveals encrypted data', () => {
  assert.deepEqual(reasoningDisplay({ type: 'reasoning', summary: [], content: [{ type: 'reasoning_text', text: 'Full reasoning' }] }),
    { text: 'Full reasoning', reasoningSource: 'raw' });
  assert.deepEqual(reasoningDisplay({ type: 'reasoning', summary: [{ text: 'Summary' }], content: [{ text: 'Full reasoning' }] }),
    { text: 'Summary', reasoningSource: 'summary' });
  assert.deepEqual(reasoningDisplay({ type: 'reasoning', summary: null, content: [{ type: 'reasoning_text', text: 'First' }, { type: 'reasoning_text', text: 'Second' }] }),
    { text: 'First\nSecond', reasoningSource: 'raw' });
  assert.equal(reasoningDisplay({ type: 'reasoning', summary: [], encrypted_content: 'opaque-secret' }), undefined);
});

test('llama.cpp Responses item_id events render raw reasoning once and retain it through completion and replay', async () => {
  const item: ContextItem = { id: 'rs_local', type: 'reasoning', summary: [], content: [{ type: 'reasoning_text', text: 'Work through the problem.' }], encrypted_content: '' };
  const message = { ...outputMessage('The answer.'), id: 'msg_local' };
  const session = createSession(), turn = newTurn('Question', []); session.turns.push(turn);
  const streamedIds: string[] = [];
  const client = new ApiClient(turnSettings, '', async () => sse([
    { type: 'response.reasoning_text.delta', item_id: item.id, delta: 'Work through ' },
    { type: 'response.reasoning_text.delta', item_id: item.id, delta: 'the problem.' },
    { type: 'response.output_text.delta', item_id: message.id, delta: 'The answer.' },
    { type: 'response.output_item.done', item }, { type: 'response.output_item.done', item: message },
    { type: 'response.completed', response: { status: 'completed', output: [item, message] } }
  ]));
  await runAgent(session, turn, client, { definitions: [], async call() { throw new Error('Unexpected tool'); } }, 1, new AbortController().signal,
    checkpoint => { if (checkpoint === false) { const part = turn.parts.find(part => part.kind === 'reasoning'); if (part) streamedIds.push(part.id); } });
  const parts = turn.parts.filter(part => part.kind === 'reasoning');
  assert.equal(parts.length, 1); assert.equal(parts[0]!.text, 'Work through the problem.'); assert.equal(parts[0]!.reasoningSource, 'raw');
  assert.equal(parts[0]!.id, streamedIds[0]); assert.deepEqual(turn.context[0], item); assert.equal(turn.status, 'complete');
});

test('Reasoning streamed by compatible servers survives empty or absent completed reasoning items', async () => {
  for (const items of [[{ id: 'rs', type: 'reasoning', summary: [] }, outputMessage('Answer')], [outputMessage('Answer')]]) {
    const session = createSession(), turn = newTurn('Question', []); session.turns.push(turn);
    const client: ModelClient = { async respond(_input, _tools, _signal, onDelta) {
      onDelta({ kind: 'reasoning', key: 'rs', reasoningSource: 'raw', text: 'Streamed thinking' }); return { items };
    } };
    await runAgent(session, turn, client, { definitions: [], async call() { throw new Error('Unexpected tool'); } }, 1, new AbortController().signal, () => undefined);
    const parts = turn.parts.filter(part => part.kind === 'reasoning');
    assert.equal(parts.length, 1); assert.equal(parts[0]!.text, 'Streamed thinking'); assert.equal(parts[0]!.reasoningSource, 'raw');
  }
});

test('Nonstreaming Responses and Chat Completions expose raw reasoning with the same display label', async () => {
  for (const mode of ['responses', 'chatCompletions'] as const) {
    const raw = mode === 'responses' ? { output: [{ id: 'rs', type: 'reasoning', summary: [], content: [{ type: 'reasoning_text', text: 'Local reasoning' }] }, outputMessage('Answer')] }
      : { choices: [{ message: { content: 'Answer', reasoning_content: '', reasoning: 'Local reasoning' }, finish_reason: 'stop' }] };
    const client = new ApiClient({ ...turnSettings, apiMode: mode }, '', async () => new Response(JSON.stringify(raw), { headers: { 'content-type': 'application/json' } }));
    const session = createSession(), turn = newTurn('Question', []); session.turns.push(turn);
    await runAgent(session, turn, client, { definitions: [], async call() { throw new Error('Unexpected tool'); } }, 1, new AbortController().signal, () => undefined);
    const part = turn.parts.find(part => part.kind === 'reasoning')!;
    assert.equal(part.text, 'Local reasoning'); assert.equal(part.reasoningSource, 'raw');
  }
});

test('Reopening old chats recovers raw reasoning from saved context while opaque reasoning stays unavailable', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aigent-reasoning-'));
  try {
    const session = createSession(), turn = newTurn('Question', []); turn.status = 'complete'; session.turns.push(turn);
    turn.context = [{ type: 'reasoning', id: 'rs_plain', summary: [], content: [{ type: 'reasoning_text', text: 'Previously hidden' }] },
      { type: 'reasoning', id: 'rs_opaque', summary: [], encrypted_content: 'opaque' }];
    turn.parts = ['plain', 'opaque'].map(id => ({ id, kind: 'reasoning', text: 'The model used reasoning but did not expose a summary.' }));
    const store = new SessionStore(directory); await store.save(session);
    const restored = await store.load(session.id);
    const parts = restored.turns[0]!.parts.filter(part => part.kind === 'reasoning');
    assert.equal(parts[0]!.text, 'Previously hidden');
    assert.equal(parts[1]!.text, NO_REASONING_TEXT);
  } finally {
    assert.equal(dirname(resolve(directory)), resolve(tmpdir())); assert.ok(basename(directory).startsWith('aigent-reasoning-'));
    await rm(directory, { recursive: true, force: true });
  }
});
