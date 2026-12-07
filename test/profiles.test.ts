import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Ajv from 'ajv';
import { portableContext, profileSecretKey, selectedProfile, settingsForChat, turnModelConfig, validateProfiles } from '../src/profiles';
import { createSession, forkSession, SessionStore } from '../src/store';
import { ContextItem } from '../src/types';
import { newTurn } from '../src/agent';
import { outputMessage, profile, settings } from './helpers';
import { fakeHost } from './fake-host';
import { ChatProvider } from '../src/chat-provider';

const first = { ...profile, supportedReasoningEfforts: ['none', 'medium', 'high', 'max'] };
const second = { ...first, id: 'second', name: 'Second model', credentialId: 'second', endpointUrl: 'https://second.test/v1', model: 'second-model', reasoningEffort: 'high' };

test('Profiles validate supported efforts, preserve independent choices, and bind shared keys to endpoints', () => {
  const catalog = { ...settings, modelProfiles: [first, second] }, session = createSession();
  session.modelProfileId = second.id;
  session.reasoningEfforts = { default: 'none', second: 'max' };
  assert.equal(settingsForChat(catalog, session).reasoningEffort, 'max');
  assert.equal(settingsForChat(catalog, { ...session, modelProfileId: 'default' }).reasoningEffort, 'none');
  assert.equal(settingsForChat(catalog, { ...session, reasoningEfforts: { second: 'minimal' } }).reasoningEffort, 'high');
  assert.equal(settingsForChat(catalog, { ...session, reasoningEfforts: { second: 'off' } }).reasoningEffort, 'off');
  assert.equal(selectedProfile({ ...catalog, modelProfiles: [first] }, session).id, 'default');

  const schema = JSON.parse(readFileSync('settings-schema.json', 'utf8')).properties['aigent.modelProfiles'];
  const validate = new Ajv({ strict: false }).compile(schema);
  assert.equal(validate([first, second]), true);
  for (const invalid of [{ id: '../key' }, { credentialId: '' }, { endpointUrl: 'file:///bad' },
    { reasoningEffort: 'minimal' }, { supportedReasoningEfforts: ['high', 'high'] },
    { supportedReasoningEfforts: ['two words'] }, { supportedReasoningEfforts: ['off'] }, { supportedReasoningEfforts: [''] },
    { temperature: NaN }, { maxContextTokens: 0 }]) {
    assert.throws(() => validateProfiles([{ ...first, ...invalid }]));
  }
  assert.throws(() => validateProfiles([first, first]), /Duplicate/);

  // Provider-specific effort names are accepted by both runtime and schema validation.
  const custom = { ...first, supportedReasoningEfforts: ['xhigh', 'ultra-1'], reasoningEffort: 'ultra-1' };
  assert.equal(validateProfiles([custom])[0]!.reasoningEffort, 'ultra-1');
  assert.equal(validate([custom]), true);
  assert.throws(() => selectedProfile({ ...catalog, defaultProfileId: 'missing' }), /default/);

  assert.equal(profileSecretKey(first), profileSecretKey({ ...first, endpointUrl: first.endpointUrl + '/chat/completions' }));
  assert.equal(profileSecretKey(first), profileSecretKey({ ...second, endpointUrl: first.endpointUrl, credentialId: first.credentialId }));
  assert.notEqual(profileSecretKey(first), profileSecretKey({ ...first, endpointUrl: second.endpointUrl }));
  assert.notEqual(profileSecretKey(first), profileSecretKey({ ...first, credentialId: second.credentialId }));
});

test('Cross-model replay retains messages and paired tools while preserving original provider history on disk', () => {
  const items: ContextItem[] = [
    { type: 'reasoning', id: 'reasoning-id', encrypted_content: 'opaque', summary: [] },
    { ...outputMessage('Visible answer'), _chat: { reasoning_details: ['private-provider-format'] } },
    { type: 'function_call', id: 'provider-call-id', call_id: 'call-1', name: 'read', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call-1', output: 'Visible tool result' }
  ];
  const original = structuredClone(items);
  assert.equal(portableContext(items, turnModelConfig(first), turnModelConfig(first)), items);
  for (const target of [second, { ...first, model: 'other' }, { ...first, apiMode: 'chatCompletions' as const },
    { ...first, id: 'other-profile' }, { ...first, credentialId: 'other-credential' }]) {
    const portable = portableContext(items, turnModelConfig(first), turnModelConfig(target));
    assert.equal(portable.length, 3);
    assert.equal(portable[0]!.content[0].text, 'Visible answer');
    assert.equal(portable[1]!.call_id, portable[2]!.call_id);
    assert.ok(!JSON.stringify(portable).includes('opaque'));
    assert.ok(!JSON.stringify(portable).includes('provider-'));
    assert.equal(portable[0]!._chat, undefined);
  }
  assert.equal(portableContext(items, undefined, turnModelConfig(first)).length, 3);
  assert.deepEqual(items, original);

  const session = createSession();
  session.modelProfileId = second.id; session.reasoningEfforts = { second: 'max' };
  session.turns.push(newTurn('Fork this message', []));
  const fork = forkSession(session, session.turns[0]!.id).session;
  assert.equal(fork.modelProfileId, 'second'); assert.deepEqual(fork.reasoningEfforts, { second: 'max' });
  fork.reasoningEfforts!.second = 'high'; assert.equal(session.reasoningEfforts.second, 'max');
});

/** Exercises real chat routing and persistence with mocked HTTP and a fake host. */
test('Profile selection, concurrent turns, replay, endpoint credentials, and reopening work through the host', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aigent-profiles-'));
  const requests: any[] = [];
  const held: Array<(output?: ContextItem[]) => void> = [];
  let hold = false, enteredKey = 'second-key';
  const h = fakeHost({ directory, user: { ...settings, modelProfiles: [first], defaultProfileId: 'default' }, inputBox: () => enteredKey });
  const { config, receive } = h;
  const messages = h.messages as any[];
  h.secrets.set(profileSecretKey(first), 'original-key');

  // The provider runs in this process; activation mirrors what the desktop app does for one window.
  let registered: ChatProvider | undefined;
  const activate = () => { registered = new ChatProvider(h.host); registered.attach(); };
  const deactivate = async () => { await registered?.shutdown(); registered = undefined; };

  // Answer model requests locally, optionally holding them open until the test releases them.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: any) => {
    requests.push({ url, body: JSON.parse(init.body), authorization: init.headers.Authorization });
    const output = hold ? await new Promise<ContextItem[]>(resolveReply => { held.push((items = [outputMessage('Done')]) => resolveReply(items)); })
      : [{ type: 'reasoning', id: 'rs-original', encrypted_content: 'opaque-original', summary: [] }, outputMessage('Done')];
    return Response.json({ status: 'completed', output });
  }) as typeof fetch;
  const state = () => [...messages].reverse().find(message => message.type === 'state');
  const until = async (predicate: () => boolean) => {
    for (let i = 0; i < 500; i++) {
      if (predicate()) return;
      await new Promise(resolveWait => setTimeout(resolveWait, 5));
    }
    assert.fail(`Host did not reach expected state: ${JSON.stringify(messages.slice(-2))}`);
  };
  const open = async () => {
    activate();
    const before = messages.length; receive({ type: 'ready' });
    await until(() => messages.slice(before).some(message => message.type === 'state'));
  };
  const select = async (sessionId: string, profileId: string, effort?: string) => {
    const before = messages.length; receive({ type: 'modelSelection', sessionId, profileId, effort });
    await until(() => messages.slice(before).some(message => message.type === 'state' && message.activeProfileId === profileId));
  };
  const save = async (profiles: any[], revision: number) => {
    receive({ type: 'saveSettings', settings: { ...state().settings, modelProfiles: profiles }, revision });
    await until(() => messages.some(message => message.type === 'settingsSaved' && message.revision === revision));
  };
  try {
    const legacySession = createSession();
    await new SessionStore(h.host.sessionsPath).save(legacySession);
    h.workspaceState.set('activeSession', legacySession.id);
    await open();

    // A chat saved without a profile is bound once to the default profile.
    assert.equal(state().session.id, legacySession.id);
    assert.equal((await new SessionStore(h.host.sessionsPath).load(legacySession.id)).modelProfileId, 'default');
    const chat1 = state().session.id;
    receive({ type: 'send', sessionId: chat1, text: 'Original turn', images: [], enabledTools: [] });
    await until(() => state().session.turns.length === 1 && !state().running);
    const oldTurnId = state().session.turns[0].id;

    // A new profile routes separately and strips opaque metadata from another model's history.
    await save([first, second], 1); await select(chat1, 'second', 'max');
    receive({ type: 'setApiKey', profileId: 'second' });
    await until(() => state().profileKeys.second === true);
    hold = true;
    receive({ type: 'send', sessionId: chat1, text: 'Second model turn', images: [], enabledTools: [] });
    await until(() => held.length === 1);
    assert.equal(requests[1].body.model, 'second-model'); assert.equal(requests[1].body.reasoning.effort, 'max');
    assert.equal(requests[1].authorization, 'Bearer second-key');
    assert.ok(!JSON.stringify(requests[1].body.input).includes('opaque-original'));
    assert.ok(!JSON.stringify(requests[1].body.input).includes('msg_1'));

    // Host validation rejects mid-turn switches while a second chat uses the default profile concurrently.
    receive({ type: 'modelSelection', sessionId: chat1, profileId: 'default', effort: 'none' });
    await until(() => messages.some(message => message.type === 'notice' && /generation before/.test(message.text)));
    receive({ type: 'newChat' }); await until(() => state().session.id !== chat1);
    const chat2 = state().session.id;
    assert.equal(state().activeProfileId, 'default');
    receive({ type: 'send', sessionId: chat2, text: 'Parallel turn', images: [], enabledTools: [] });
    await until(() => held.length === 2);
    assert.equal(requests[2].body.model, first.model); assert.equal(requests[2].authorization, 'Bearer original-key');

    // A tool-loop continuation keeps its original model and effort even if external settings change.
    config.modelProfiles = [first, { ...second, model: 'edited-model', reasoningEffort: 'none' }];
    held[0]!([{ type: 'function_call', call_id: 'missing-tool', name: 'missing', arguments: '{}' }]);
    await until(() => held.length === 3);
    assert.equal(requests[3].body.model, 'second-model'); assert.equal(requests[3].body.reasoning.effort, 'max');
    const completionStart = messages.length;
    held[1]!(); held[2]!();
    await until(() => messages.slice(completionStart).some(message => message.type === 'chatActivity' && message.anyRunning === false));
    hold = false;
    receive({ type: 'openSession', id: chat1 }); await until(() => state().session.id === chat1);
    assert.equal(state().activeProfileId, 'second'); assert.equal(state().activeEffort, 'max');

    const stored = JSON.parse(await readFile(join(h.host.sessionsPath, `${chat1}.json`), 'utf8'));
    assert.equal(stored.turns[0].context[0].encrypted_content, 'opaque-original');
    assert.equal(stored.turns[1].modelConfig.model, 'second-model');
    assert.ok(!JSON.stringify(stored).includes('original-key')); assert.ok(!JSON.stringify(messages).includes('second-key'));
    receive({ type: 'fork', sessionId: chat1, turnId: oldTurnId });
    await until(() => state().session.id !== chat1);
    const forkId = state().session.id;
    assert.equal(state().activeProfileId, 'second'); assert.equal(state().activeEffort, 'max');

    // Reopening retains selections; editing a route cannot reuse the key saved for its former endpoint.
    await deactivate(); await open();
    assert.equal(state().session.id, forkId); assert.equal(state().activeEffort, 'max');
    await save([first, { ...second, endpointUrl: 'https://changed.test/v1' }], 2);
    assert.equal(state().profileKeys.second, false);
    receive({ type: 'send', sessionId: forkId, text: 'Different endpoint', images: [], enabledTools: [] });
    await until(() => state().session.turns.length === 1 && !state().running);
    assert.match(requests.at(-1).url, /changed\.test/); assert.equal(requests.at(-1).authorization, undefined);
    await save([first], 3);
    assert.equal(state().activeProfileId, 'default');
  } finally {
    for (const finish of held) finish();
    await deactivate();
    globalThis.fetch = originalFetch;
    h.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
