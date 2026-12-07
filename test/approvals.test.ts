import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApprovalManager, AuthorizationState, PermissionError, serverDisplay, serverFingerprint, ToolRequest } from '../src/approvals';
import { PermissionEngine, policyRevision } from '../src/permissions';
import { McpServerConfig } from '../src/types';
import { ToolAssessment, ToolReviewer } from '../src/reviewer';

function harness(policy: unknown = 'ask') {
  const server: McpServerConfig = { id: 'files', transport: 'stdio', command: 'node' };
  const fingerprint = serverFingerprint(server, 'root');
  let stopped = false;
  let state: AuthorizationState;
  const setPolicy = (value: unknown) => {
    const layers = [{ source: 'User', value }];
    state = {
      engine: new PermissionEngine(layers), revision: policyRevision(layers), workspace: 'root',
      servers: new Map([['files', fingerprint]])
    };
  };
  setPolicy(policy);
  const manager = new ApprovalManager(() => state, () => undefined, () => { stopped = true; }, [fingerprint]);
  const request: ToolRequest = {
    serverId: 'files', toolName: 'read', serverFingerprint: fingerprint,
    schemaFingerprint: 'schema1', arguments: { path: 'docs/a' }
  };
  return {
    manager, server, request, setPolicy, state: () => state, stopped: () => stopped,
    turn: (id = 'turn1', chatId = 'chat1', reviewer?: ToolReviewer) => manager.forTurn(chatId, id, () => 'normal', reviewer)
  };
}

const outcome = (expected: string) => (error: unknown) => error instanceof PermissionError && error.outcome === expected;
const low: ToolAssessment = { risk: 'low', explanation: 'This reads one requested project file.' };
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test('Mode changes, grant revocation, and closing a chat leave other approvals and reviews valid', async () => {
  for (const change of ['mode', 'revoke', 'close']) {
    const h = harness();
    const signal = new AbortController().signal;
    const pendingA = h.turn('a', 'chatA').authorize(h.request, signal);
    const pendingB = h.turn('b', 'chatB').authorize(h.request, signal);
    const cardB = h.manager.cards.find(card => card.chatId === 'chatB')!;
    const cancelledA = change === 'close' ? assert.rejects(pendingA, outcome('permission_cancelled')) : undefined;

    if (change === 'mode') h.manager.setMode('chatA', 'always');
    if (change === 'revoke') h.manager.revoke('chatA');
    if (change === 'close') h.manager.closeChat('chatA');
    await tick();
    assert.equal(h.manager.cards.find(card => card.chatId === 'chatB')?.id, cardB.id);
    assert.equal(h.manager.reply('chatA', cardB.id, 'once'), false);
    h.manager.reply('chatB', cardB.id, 'once');
    const authorizationB = await pendingB;

    if (change === 'revoke') h.manager.reply('chatA', h.manager.cards.find(card => card.chatId === 'chatA')!.id, 'once');
    if (cancelledA) await cancelledA; else (await pendingA).check();
    h.manager.revoke('chatA'); authorizationB.check();
    h.manager.dispose();
  }

  const h = harness(); h.manager.setMode('chatB', 'auto');
  let finish!: (assessment: ToolAssessment) => void;
  let reviewSignal!: AbortSignal;
  const pending = h.turn('b', 'chatB', async (_request, signal) => {
    reviewSignal = signal;
    return new Promise(resolve => { finish = resolve; });
  }).authorize(h.request, new AbortController().signal);
  await tick();
  h.manager.setMode('chatA', 'always'); h.manager.revoke('chatA'); h.manager.closeChat('chatA');
  assert.equal(reviewSignal.aborted, false);
  finish(low); (await pending).check(); h.manager.dispose();
});

test('Auto authorizes low risk calls and records the risk-only assessment without creating grants', async () => {
  const h = harness(); h.manager.setMode('chat1', 'auto');
  let reviews = 0, history: any;
  const host = h.turn('turn1', 'chat1', async () => { reviews++; return low; });
  const observer = { decision: (value: any) => { history = value; } };
  (await host.authorize(h.request, new AbortController().signal, observer)).check();
  assert.equal(history.method, 'auto'); assert.deepEqual(history.review.assessment, low);
  assert.equal(h.manager.cards.length, 0); assert.equal(h.manager.listGrants('chat1').length, 0);
  (await host.authorize(h.request, new AbortController().signal, observer)).check();
  assert.equal(reviews, 2);
});

test('Repeat intervention identifies the originating chat and turn when stopping concurrent work', async () => {
  const h = harness('allow');
  const stops: string[][] = [];
  const manager = new ApprovalManager(h.state, () => undefined, (chatId, turnId) => { stops.push([chatId, turnId]); }, [h.request.serverFingerprint]);
  try {
    const signal = new AbortController().signal;
    const a = manager.forTurn('chatA', 'turnA', () => 'normal');
    const b = manager.forTurn('chatB', 'turnB', () => 'normal');
    for (let attempt = 0; attempt < 2; attempt++) (await a.authorize(h.request, signal)).check();
    const third = a.authorize(h.request, signal);
    const rejected = assert.rejects(third, outcome('permission_cancelled'));
    manager.reply('chatA', manager.cards[0]!.id, 'stop'); await rejected;
    assert.deepEqual(stops, [['chatA', 'turnA']]);
    (await b.authorize(h.request, signal)).check();
  } finally { manager.dispose(); h.manager.dispose(); }
});

test('Auto falls back to a human for med/high, invalid, failed, and missing reviewers', async () => {
  const reviewers: Array<ToolReviewer | undefined> = [
    async () => ({ ...low, risk: 'med' }), async () => ({ ...low, risk: 'high' }),
    async () => ({ ...low, risk: 'invalid' } as any), async () => ({ ...low, extra: true }),
    async () => { throw new Error('Reviewer timed out'); }, undefined
  ];
  for (const reviewer of reviewers) {
    const h = harness(); h.manager.setMode('chat1', 'auto');
    let history: any;
    const pending = h.turn('turn1', 'chat1', reviewer).authorize(h.request, new AbortController().signal, { decision: value => { history = value; } });
    await tick();
    const card = h.manager.cards[0]!;
    assert.equal(card.kind, 'tool'); assert.ok(card.review?.assessment || card.review?.error);
    if (card.review?.assessment) assert.ok(['med', 'high'].includes(card.review.assessment.risk));
    h.manager.reply('chat1', card.id, 'once'); (await pending).check();
    assert.equal(history.method, 'once'); assert.deepEqual(history.review, card.review);
  }
});

test('Auto respects policy decisions, exact user grants, server acceptance, and repeat intervention', async () => {
  for (const policy of ['allow', 'deny']) {
    const h = harness(policy); h.manager.setMode('chat1', 'auto');
    const pending = h.turn('turn1', 'chat1', async () => { assert.fail('Policy decides before the reviewer.'); return low; })
      .authorize(h.request, new AbortController().signal);
    if (policy === 'deny') await assert.rejects(pending, outcome('permission_denied')); else (await pending).check();
  }
  const h = harness(); h.manager.setMode('chat1', 'auto');
  let reviews = 0;
  const host = h.turn('turn1', 'chat1', async () => { reviews++; return { ...low, risk: 'high' }; });
  const signal = new AbortController().signal;
  const first = host.authorize(h.request, signal); await tick();
  h.manager.reply('chat1', h.manager.cards[0]!.id, 'chat'); (await first).check();
  (await host.authorize(h.request, signal)).check(); assert.equal(reviews, 1);
  const third = host.authorize(h.request, signal);
  assert.equal(h.manager.cards[0]!.kind, 'repeat'); assert.equal(reviews, 1);
  h.manager.reply('chat1', h.manager.cards[0]!.id, 'continue'); (await third).check();
  const server = { ...h.server, command: 'different-command' };
  h.state().servers.set('files', serverFingerprint(server, 'root'));
  const startup = h.turn('turn2', 'chat1', async () => { assert.fail('Startup must be accepted manually.'); return low; }).acceptServer(server, signal);
  assert.equal(h.manager.cards[0]!.kind, 'server'); h.manager.reply('chat1', h.manager.cards[0]!.id, 'reject');
  await assert.rejects(startup, outcome('permission_rejected'));
});

test('In-flight review cannot authorize after policy, mode, configuration, or cancellation changes', async () => {
  for (const change of ['deny', 'normal', 'server', 'cancel', 'close', 'dispose']) {
    const h = harness(); h.manager.setMode('chat1', 'auto');
    let finish!: (assessment: ToolAssessment) => void;
    const host = h.turn('turn1', 'chat1', async () => new Promise(resolve => { finish = resolve; }));
    const controller = new AbortController();
    const pending = host.authorize(h.request, controller.signal); await tick();
    if (change === 'deny') { h.setPolicy('deny'); h.manager.invalidate(); }
    if (change === 'normal') h.manager.setMode('chat1', 'normal');
    if (change === 'server') h.state().servers.set('files', 'changed');
    if (change === 'cancel') controller.abort();
    if (change === 'close') h.manager.closeChat('chat1');
    if (change === 'dispose') h.manager.dispose();
    if (change === 'normal') {
      // A provider ignoring cancellation cannot delay the new manual prompt.
      await tick(); assert.equal(h.manager.cards.length, 1); assert.equal(h.manager.cards[0]!.review, undefined);
      h.manager.reply('chat1', h.manager.cards[0]!.id, 'reject');
      await assert.rejects(pending, outcome('permission_rejected'));
    } else {
      const rejected = assert.rejects(pending); finish(low); await rejected;
      assert.equal(h.manager.cards.length, 0);
    }
    finish(low);
  }
  const h = harness(); h.manager.setMode('chat1', 'auto');
  const authorization = await h.turn('turn1', 'chat1', async () => low).authorize(h.request, new AbortController().signal);
  h.manager.invalidate(); assert.throws(() => authorization.check(), outcome('permission_cancelled'));
});

test('Allow once is consumed; stale, duplicate, foreign-chat, and invalid replies cannot authorize calls', async () => {
  const h = harness(), host = h.turn(), signal = new AbortController().signal;
  const pending = host.authorize(h.request, signal);
  const id = h.manager.cards[0]!.id;
  assert.equal(h.manager.reply('foreign', id, 'once'), false);
  assert.equal(h.manager.reply('chat1', id, 'continue'), false);
  assert.equal(h.manager.reply('chat1', id, 'once'), true);
  assert.equal(h.manager.reply('chat1', id, 'once'), false);
  (await pending).check();
  const next = host.authorize(h.request, signal);
  assert.notEqual(h.manager.cards[0]!.id, id);
  h.manager.reply('chat1', h.manager.cards[0]!.id, 'reject');
  await assert.rejects(next, outcome('permission_rejected'));
});

test('Exact canonical chat grants survive new turns but not different arguments, schemas, forks, or chat close', async () => {
  const h = harness(), signal = new AbortController().signal;
  h.request.arguments = { z: 1, a: [true] };
  const pending = h.turn().authorize(h.request, signal);
  h.manager.reply('chat1', h.manager.cards[0]!.id, 'chat');
  (await pending).check();
  (await h.turn('turn2').authorize({ ...h.request, arguments: { a: [true], z: 1 } }, signal)).check();
  assert.equal(h.manager.cards.length, 0);
  for (const request of [{ ...h.request, arguments: { z: '1', a: [true] } }, { ...h.request, schemaFingerprint: 'schema2' }]) {
    const pending = h.turn('next').authorize(request, signal);
    assert.equal(h.manager.cards.length, 1);
    h.manager.reply('chat1', h.manager.cards[0]!.id, 'reject');
    await assert.rejects(pending, outcome('permission_rejected'));
  }
  const fork = h.turn('turn3', 'fork').authorize(h.request, signal);
  assert.equal(h.manager.cards.length, 1); h.manager.closeChat('fork');
  await assert.rejects(fork, outcome('permission_cancelled'));
  h.manager.closeChat('chat1'); assert.equal(h.manager.listGrants('chat1').length, 0);
});

test('Policy changes during approval reevaluate denies and replace pending IDs for new asks', async () => {
  const h = harness(), host = h.turn(), signal = new AbortController().signal;
  const pending = host.authorize(h.request, signal), id = h.manager.cards[0]!.id;
  h.setPolicy('deny'); h.manager.invalidate();
  await assert.rejects(pending, outcome('permission_denied'));
  assert.equal(h.manager.reply('chat1', id, 'once'), false);
  h.setPolicy('ask');
  const again = host.authorize(h.request, signal), oldId = h.manager.cards[0]!.id;
  h.setPolicy({ '*': 'ask' }); h.manager.invalidate();
  await Promise.resolve();
  const newId = h.manager.cards[0]!.id;
  assert.notEqual(newId, oldId);
  assert.equal(h.manager.reply('chat1', oldId, 'chat'), false);
  h.manager.reply('chat1', newId, 'once'); (await again).check();
});

test('An approval cannot dispatch after a late policy, server, workspace, or cancellation change', async () => {
  for (const change of ['policy', 'server', 'workspace', 'cancel']) {
    const h = harness(), controller = new AbortController();
    const pending = h.turn().authorize(h.request, controller.signal);
    h.manager.reply('chat1', h.manager.cards[0]!.id, 'once');
    const authorization = await pending;
    if (change === 'policy') h.setPolicy('deny');
    if (change === 'server') h.state().servers.set('files', 'changed');
    if (change === 'workspace') h.state().workspace = 'elsewhere';
    if (change === 'cancel') controller.abort();
    assert.throws(() => authorization.check());
  }
});

test('Stop/disposal immediately clear waiting requests, and reload has no grants', async () => {
  const h = harness(), controller = new AbortController();
  const pending = h.turn().authorize(h.request, controller.signal);
  controller.abort();
  await assert.rejects(pending); assert.equal(h.manager.cards.length, 0);
  const next = h.turn('turn2').authorize(h.request, new AbortController().signal);
  h.manager.dispose(); await assert.rejects(next, outcome('permission_cancelled'));
  assert.equal(harness().manager.listGrants('chat1').length, 0);
});

test('Always satisfies asks but never denies or repeat intervention; continuation only clears repeat guard', async () => {
  const h = harness(), host = h.turn(), signal = new AbortController().signal;
  h.manager.setMode('chat1', 'always');
  (await host.authorize(h.request, signal)).check();
  (await host.authorize({ ...h.request, arguments: { path: 'docs/a' } }, signal)).check();
  const third = host.authorize(h.request, signal);
  assert.equal(h.manager.cards[0]!.kind, 'repeat');
  h.setPolicy('deny');
  h.manager.reply('chat1', h.manager.cards[0]!.id, 'continue');
  await assert.rejects(third, outcome('permission_denied'));
  assert.equal(h.stopped(), false);
  h.manager.dispose();
});

test('Denied and rejected attempts count toward the repeat guard; different arguments and turns reset it', async () => {
  const h = harness('deny'), host = h.turn(), signal = new AbortController().signal;
  await assert.rejects(host.authorize(h.request, signal), outcome('permission_denied'));
  await assert.rejects(host.authorize(h.request, signal), outcome('permission_denied'));
  const third = host.authorize(h.request, signal);
  assert.equal(h.manager.cards[0]!.kind, 'repeat');
  h.manager.reply('chat1', h.manager.cards[0]!.id, 'stop');
  await assert.rejects(third, outcome('permission_cancelled')); assert.equal(h.stopped(), true);
  await assert.rejects(host.authorize({ ...h.request, arguments: { path: 'different' } }, signal), outcome('permission_denied'));
  await assert.rejects(h.turn('new-turn').authorize(h.request, signal), outcome('permission_denied'));
  assert.equal(h.manager.cards.length, 0);
});

test('Mode changes cannot bypass a pending repeat intervention or silently stop the turn', async () => {
  const h = harness(), host = h.turn(), signal = new AbortController().signal;
  h.manager.setMode('chat1', 'always');
  await host.authorize(h.request, signal); await host.authorize(h.request, signal);
  const pending = host.authorize(h.request, signal), oldId = h.manager.cards[0]!.id;
  h.manager.setMode('chat1', 'normal'); await Promise.resolve();
  assert.equal(h.stopped(), false);
  assert.equal(h.manager.cards[0]!.kind, 'repeat');
  assert.notEqual(h.manager.cards[0]!.id, oldId);
  h.manager.reply('chat1', h.manager.cards[0]!.id, 'continue'); await Promise.resolve();
  assert.equal(h.manager.cards[0]!.kind, 'tool');
  h.manager.reply('chat1', h.manager.cards[0]!.id, 'reject');
  await assert.rejects(pending, outcome('permission_rejected'));
});

test('New or changed startup configurations need acceptance; mode and grants do not accept them', async () => {
  const server: McpServerConfig = {
    id: 'remote', transport: 'http', url: 'https://example.test/mcp?token=private',
    headers: { Authorization: 'Bearer ${secret:credential}' }
  };
  const fingerprint = serverFingerprint(server, 'root');
  const state: AuthorizationState = {
    engine: new PermissionEngine([{ source: 'User', value: 'allow' }]), revision: '1',
    workspace: 'root', servers: new Map([['remote', fingerprint]])
  };
  let saved: string[] = [];
  const manager = new ApprovalManager(() => state, () => undefined, () => undefined, [], async values => { saved = values; });
  manager.setMode('chat', 'always');
  const host = manager.forTurn('chat', 'turn', () => 'normal');
  const pending = host.acceptServer(server, new AbortController().signal);
  assert.equal(manager.cards[0]!.kind, 'server');
  assert.ok(!JSON.stringify(manager.cards).includes('private'));
  assert.ok(!JSON.stringify(manager.cards).includes('Bearer'));
  assert.ok(JSON.stringify(manager.cards).includes('credential'));
  manager.reply('chat', manager.cards[0]!.id, 'once'); await pending;
  assert.deepEqual(saved, [fingerprint]); host.checkServer(server);
  state.servers.set('remote', 'changed'); assert.throws(() => host.checkServer(server));
});

test('Startup cards show credential names while redacting recognized literal secret flags', () => {
  const display = serverDisplay({ id: 'local', transport: 'stdio', command: 'node',
    args: ['server.js', '--token', 'private', '--password=hidden', '--port', '1234'],
    env: { TOKEN: '${secret:credential-name}' } }, 'G:/workspace');
  assert.deepEqual(display.arguments, ['server.js', '--token', '[redacted]', '--password=[redacted]', '--port', '1234']);
  assert.equal(display.cwd, 'G:/workspace');
  assert.deepEqual(display.credentialReferences, ['credential-name']);
  assert.ok(!JSON.stringify(display).includes('private'));
});
