import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { sse, outputMessage, profile, settings } from './helpers';
import { fakeHost } from './fake-host';
import { ChatProvider } from '../src/chat-provider';
import { toolAlias } from '../src/mcp';
import { profileSecretKey, selectedProfile } from '../src/profiles';
import { createSession, SessionStore } from '../src/store';
import type { ShellSessions } from '../src/shell';

test('Chat provider coordinates settings, persisted chats, forks, concurrent streams, and independent MCP approvals', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aigent-provider-'));
  const user: Record<string, any> = { ...settings, reasoningEffort: 'off' };
  delete user.maxToolResultChars; // Existing installations receive the default.
  const h = fakeHost({ directory, user, inputBox: options => { assert.equal(options.password, true); return 'private-test-key'; } });
  const { config, receive } = h;
  const messages = h.messages as any[], openedLinks = h.openedLinks;
  const workspace = h.workspaceFolder, sessions = h.host.sessionsPath;

  // Record every write of the remembered approval mode, including writes that leave it unchanged.
  const permissionWrites: Array<{ value: unknown; target: string }> = [];
  const updateMany = h.store.updateMany.bind(h.store);
  h.store.updateMany = async (values, target) => {
    if ('permissionMode' in values) permissionWrites.push({ value: values.permissionMode, target });
    return updateMany(values, target);
  };

  // Scenario switches for the fake model endpoint below.
  let requests = 0, toolScenario = false, toolRound = 0, fileScenario = false;
  let reviewerCalls = 0, reviewerRisk = 'low';
  let holdResponses = false, parallelTools = false;
  const held: Array<{ body: any; signal: AbortSignal; emit(text: string): void; finish(text: string): void }> = [];
  const reviewInputs: any[] = [];
  const modelTools: string[][] = [];
  const modelInputs: any[][] = [];

  // The provider runs in this process; activation mirrors what the desktop app does for one window.
  let registered: any;
  const activate = () => { registered = new ChatProvider(h.host); registered.attach(); };
  const deactivate = async () => { await registered?.shutdown(); };

  // Answer model and reviewer requests locally so no API credits are spent.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: any, init: any) => {
    const body = JSON.parse(init.body);
    assert.equal(init.headers.Authorization, 'Bearer private-test-key');
    if (body.text?.format?.name === 'tool_assessment') {
      reviewerCalls++;
      assert.equal(body.model, config.reviewerModel || profile.model);
      assert.equal(body.text.format.strict, true);
      const input = JSON.parse(body.input);
      reviewInputs.push(input);
      assert.equal(input.tool.server, 'fixture'); assert.equal(input.tool.name, 'echo');
      assert.deepEqual(input.tool.arguments, { value: 'host approved' });
      assert.ok(input.tool.inputSchema); assert.equal(typeof input.tool.description, 'string');
      assert.match(input.userRequests.at(-1).text, /reviewer/);
      return Response.json({ status: 'completed', output: [outputMessage(JSON.stringify({
        risk: reviewerRisk, explanation: 'The tool performs the requested operation.'
      }))] });
    }
    requests++;
    modelInputs.push(body.input);
    modelTools.push((body.tools ?? []).map((tool: any) => tool.name));
    if (fileScenario) {
      const output = toolRound++ === 0
        ? [{ type: 'function_call', call_id: 'file-call', name: 'write', arguments: '{"path":"builtin.txt","content":"built-in write"}' }]
        : [outputMessage('File saved')];
      return sse([{ type: 'response.completed', response: { status: 'completed', output } }]);
    }
    if (holdResponses) {
      const signal: AbortSignal = init.signal;
      let stream!: ReadableStreamDefaultController<Uint8Array>;
      const emit = (event: any) => stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
      const abort = () => stream.error(new DOMException('Stopped', 'AbortError'));
      const response = new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }),
        { headers: { 'content-type': 'text/event-stream' } });
      signal.addEventListener('abort', abort, { once: true });
      held.push({ body, signal,
        emit: text => emit({ type: 'response.output_text.delta', output_index: 0, delta: text }),
        finish: text => {
          emit({ type: 'response.completed', response: { status: 'completed', output: [outputMessage(text)],
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } });
          signal.removeEventListener('abort', abort); stream.close();
        }
      });
      if (signal.aborted) abort();
      return response;
    }
    if (toolScenario) {
      const needsTool = parallelTools ? !body.input.some((item: any) => item.type === 'function_call_output') : toolRound++ === 0;
      const output = needsTool
        ? [{ type: 'function_call', call_id: 'host-call', name: toolAlias('fixture', 'echo'), arguments: '{"value":"host approved"}' }]
        : [outputMessage('Authorized tool completed')];
      return sse([{ type: 'response.completed', response: { status: 'completed', output } }]);
    }
    // Plain chat turns may offer only the built-in file tools; no MCP server is started for them.
    for (const tool of body.tools ?? []) assert.ok(['read', 'edit', 'write', 'grep', 'find', 'ls'].includes(tool.name), tool.name);
    return sse([{ type: 'response.completed', response: { status: 'completed', output: [outputMessage(`Answer ${requests}`)], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } }]);
  }) as typeof fetch;

  const waitFor = async (predicate: () => boolean) => {
    for (let attempt = 0; attempt < 1000; attempt++) { if (predicate()) return; await new Promise(resolveWait => setTimeout(resolveWait, 5)); }
    assert.fail(`Provider did not reach expected state. Notices: ${JSON.stringify(messages.filter(message => message.type === 'notice'))}`);
  };
  const latestState = () => messages.filter(message => message.type === 'state').at(-1) as any;
  try {
    await writeFile(join(workspace, 'agents.md'), 'Use SVN for this project.');

    // A chat left active by another workspace must not leak that workspace's instructions into this one.
    const otherWorkspaceChat = createSession();
    otherWorkspaceChat.workspaceInstructions = { path: '/other/AGENTS.md', text: 'Other workspace rules.' };
    await new SessionStore(sessions).save(otherWorkspaceChat);
    h.globalState.set('activeSession', otherWorkspaceChat.id);

    activate();
    await registered.openSettings(); assert.ok(!messages.some(message => message.type === 'showSettings'));
    receive({ type: 'ready' }); await waitFor(() => messages.some(message => message.type === 'showSettings'));
    assert.equal(latestState().version, '1.2.3-test');
    assert.equal(latestState().session.workspaceInstructions.text, 'Use SVN for this project.');
    assert.equal(latestState().session.turns.length, 0);
    assert.equal(latestState().toolCount, 6); // File tools; Bash is not offered by this host.

    // Chats from other workspaces are hidden by default and listed when the setting is on.
    const currentChat = latestState().session.id;
    const listedIds = () => latestState().sessions.map((session: any) => session.id);
    assert.equal(JSON.parse(await readFile(join(sessions, `${currentChat}.json`), 'utf8')).workspace, workspace);
    assert.deepEqual(listedIds(), [currentChat]);
    const resetsBefore = messages.length;
    config.showOtherWorkspaceChats = true;
    await waitFor(() => messages.length > resetsBefore && listedIds().includes(otherWorkspaceChat.id));
    assert.deepEqual(new Set(listedIds()), new Set([currentChat, otherWorkspaceChat.id]));
    delete config.showOtherWorkspaceChats;
    await waitFor(() => !listedIds().includes(otherWorkspaceChat.id));
    assert.equal(requests, 0);
    assert.equal(latestState().settings.maxToolResultChars, 20000);
    const mcpServers = { time: { command: 'uvx', args: ['mcp-server-time'], enabled: false } };
    receive({ type: 'saveSettings', revision: 1, settings: { ...settings, mcpServers } });
    await waitFor(() => messages.at(-1)?.type === 'settingsSaved');
    assert.deepEqual(config.mcpServers, mcpServers);
    assert.deepEqual(latestState().settings.mcpServers, mcpServers);
    assert.equal(messages.at(-1).revision, 1);
    // Rapid edits and the extra close save must finish in order without being dropped.
    for (const [revision, maxToolResultChars] of [[2, 111], [3, 222], [4, 20000]]) {
      receive({ type: 'saveSettings', revision, settings: { ...settings, mcpServers, maxToolResultChars } });
    }
    await waitFor(() => messages.at(-1)?.type === 'settingsSaved' && messages.at(-1).revision === 4);
    assert.deepEqual(messages.filter(message => message.type === 'settingsSaved').map(message => message.revision), [1, 2, 3, 4]);
    // Settings-file change events add states of their own; the published values must still follow the save order.
    const published = messages.filter(message => message.type === 'state').map(message => message.settings.maxToolResultChars);
    assert.deepEqual(published.filter((value, index) => value !== published[index - 1]).slice(-3), [111, 222, 20000]);
    assert.equal(config.maxToolResultChars, 20000);
    for (const maxToolResultChars of [-1, 1.5, '100', null, Number.MAX_SAFE_INTEGER + 1]) {
      receive({ type: 'saveSettings', settings: { ...settings, maxToolResultChars } });
      await waitFor(() => messages.at(-1)?.type === 'settingsSaveFailed' && messages.at(-1).text.includes('Tool result limit'));
      assert.equal(config.maxToolResultChars, 20000);
    }
    receive({ type: 'saveSettings', settings: { ...settings, maxToolResultChars: 0, mcpServers } });
    await waitFor(() => messages.at(-1)?.type === 'settingsSaved');
    assert.equal(config.maxToolResultChars, 0);
    const savedCount = messages.filter(message => message.type === 'settingsSaved').length;
    receive({ type: 'saveSettings', settings: { ...settings, mcpServers: { time: { command: 'uvx', args: 'invalid' } } } });
    await waitFor(() => messages.at(-1)?.type === 'settingsSaveFailed' && messages.at(-1).text.includes('Invalid args'));
    assert.deepEqual(config.mcpServers, mcpServers);
    assert.equal(messages.filter(message => message.type === 'settingsSaved').length, savedCount);
    receive({ type: 'openLink', url: 'https://example.com/markdown' }); await waitFor(() => openedLinks.length === 1);
    assert.equal(openedLinks[0], 'https://example.com/markdown');
    receive({ type: 'openLink', url: 'command:workbench.action.files.openFile' });
    await waitFor(() => messages.some(message => message.type === 'notice' && message.text.includes('Only HTTP')));
    assert.equal(openedLinks.length, 1);
    receive({ type: 'openFile', path: 'command:workbench.action.files.openFile' });
    await waitFor(() => messages.some(message => message.type === 'notice' && message.text.includes('Invalid file path')));
    assert.equal(openedLinks.length, 1);
    await registered.setApiKey(); assert.equal(h.secrets.get(profileSecretKey(selectedProfile(registered.settings.read()))), 'private-test-key');
    assert.ok(!JSON.stringify(messages).includes('private-test-key'));
    receive({ type: 'send', text: '  indented prompt', images: [] });
    await waitFor(() => latestState()?.session.turns[0]?.status === 'complete');
    const original = latestState().session;
    assert.equal(modelInputs[0]![0].role, 'user');
    assert.match(modelInputs[0]![0].content[0].text, /Use SVN for this project\./);
    assert.equal(modelInputs[0]![1].content[0].text, '  indented prompt');
    assert.equal(original.turns[0].text, '  indented prompt'); assert.equal(original.usage.total, 15); assert.equal(requests, 1);
    receive({ type: 'send', text: 'second prompt', images: [] });
    await waitFor(() => latestState()?.session.turns[1]?.status === 'complete');
    const selected = latestState().session.turns[1];
    await writeFile(join(workspace, 'agents.md'), 'Updated project guidance.');
    receive({ type: 'fork', turnId: selected.id });
    await waitFor(() => latestState()?.session.id !== original.id && messages.at(-1)?.type === 'draft');
    assert.equal(latestState().session.turns.length, 1); assert.equal(messages.at(-1).text, 'second prompt'); assert.equal(requests, 2);
    assert.equal(messages.at(-1).forked, true);
    assert.equal(latestState().session.workspaceInstructions.text, 'Use SVN for this project.');

    // The other workspace's chat, the original chat, and its fork are all stored.
    assert.equal((await readdir(sessions)).filter(file => file.endsWith('.json')).length, 3);

    // The legacy list form of MCP servers is shown and saved in the keyed form without starting a server.
    config.mcpServers = [{ id: 'listed', transport: 'stdio', command: 'invalid-command-should-never-run' }];
    await registered.sendState();
    assert.deepEqual(latestState().settings.mcpServers, { listed: { command: 'invalid-command-should-never-run' } });
    receive({ type: 'saveSettings', settings: latestState().settings });
    await waitFor(() => messages.at(-1)?.type === 'settingsSaved');
    assert.deepEqual(config.mcpServers, { listed: { command: 'invalid-command-should-never-run' } });
    assert.equal(requests, 2);

    // File-only turns run without accepting or launching the configured MCP server.
    fileScenario = true;
    receive({ type: 'send', text: 'Write builtin.txt', images: [], enabledTools: ['write'] });
    await waitFor(() => registered.approvals.cards[0]?.toolName === 'write');
    const fileCard = registered.approvals.cards[0];
    assert.equal(fileCard.source.id, 'files');
    receive({ type: 'approvalReply', id: fileCard.id, decision: 'once' });
    await waitFor(() => latestState().session.turns.at(-1)?.status === 'complete');
    assert.equal(await readFile(join(workspace, 'builtin.txt'), 'utf8'), 'built-in write');
    assert.deepEqual(modelTools.at(-1), ['write']);
    assert.deepEqual(latestState().serverStatus, {});
    assert.equal(latestState().toolCount, 6);
    const fileChange = latestState().fileChanges[0];
    assert.deepEqual({ path: fileChange.path, added: fileChange.added, removed: fileChange.removed },
      { path: 'builtin.txt', added: 1, removed: 0 });
    assert.ok(messages.some(message => message.type === 'fileChanges' && message.files[0]?.id === fileChange.id));
    receive({ type: 'openFileDiff', sessionId: latestState().session.id, id: fileChange.id });
    await waitFor(() => h.diffs.length === 1);
    assert.equal(h.diffs[0]!.currentPath.toLowerCase(), join(workspace, 'builtin.txt').toLowerCase());
    assert.match(h.diffs[0]!.title, /builtin\.txt \(Chat original ↔ Current\)/);
    assert.equal(await h.diffs[0]!.original(), '');

    // Ignore forged paths and unknown identities; only recorded targets reach the diff viewer.
    receive({ type: 'openFileDiff', sessionId: latestState().session.id, id: fileChange.id, path: '../secret' });
    receive({ type: 'openFileDiff', sessionId: latestState().session.id, id: '../../secret' });
    await new Promise(resolveWait => setImmediate(resolveWait));
    assert.equal(h.diffs.length, 1);

    const changedChat = latestState().session.id;
    await registered.newChat();
    assert.deepEqual(latestState().fileChanges, []);
    receive({ type: 'closeChat', sessionId: changedChat });
    await waitFor(() => !registered.chats.has(changedChat));
    receive({ type: 'openSession', id: changedChat });
    await waitFor(() => latestState().session.id === changedChat);
    assert.deepEqual(latestState().fileChanges, [fileChange]);
    fileScenario = false; toolRound = 0;

    // An invalid policy must not leave file tools in the advertised catalog.
    config.permission = 'invalid';
    receive({ type: 'send', text: 'Chat with tools disabled', images: [] });
    await waitFor(() => latestState().session.turns.at(-1)?.text === 'Chat with tools disabled'
      && latestState().session.turns.at(-1)?.status === 'complete');
    assert.deepEqual(modelTools.at(-1), []);
    assert.equal(latestState().toolCount, 0);
    delete config.permission;

    // Exercise the real host control path while its asynchronous generation is waiting.
    const callLog = join(directory, 'mcp-calls.jsonl');
    config.mcpServers = { fixture: { command: process.execPath, args: [resolve('test/fixtures/mcp-server.mjs')],
      env: { TEST_MCP_CALL_LOG: callLog } } };
    toolScenario = true;
    const pendingCard = () => messages.filter(message => message.type === 'approvals').at(-1)?.cards[0];
    receive({ type: 'send', text: 'Approve one tool', images: [] });
    await waitFor(() => pendingCard()?.kind === 'server');
    assert.equal(latestState().running, true);
    const startupId = pendingCard().id;
    receive({ type: 'approvalReply', id: startupId, decision: 'once', arguments: {} });
    await new Promise(resolveWait => setTimeout(resolveWait, 10));
    assert.equal(pendingCard()?.id, startupId); // Extra payload fields cannot replace the request.
    receive({ type: 'approvalReply', id: startupId, decision: 'once' });
    await waitFor(() => pendingCard()?.kind === 'tool');
    receive({ type: 'approvalReply', id: pendingCard().id, decision: 'once' });
    await waitFor(() => latestState()?.session.turns.at(-1)?.status === 'complete');
    const approvedPart = latestState().session.turns.at(-1).parts.find((part: any) => part.kind === 'tool');
    assert.equal(approvedPart.permission.method, 'once'); assert.equal(approvedPart.result, 'host approved');
    assert.equal((await readFile(callLog, 'utf8')).trim().split('\n').length, 1);

    // Discovery reuses server acceptance, exposes original command names, and executes no commands.
    const chatId = latestState().session.id;
    receive({ type: 'discoverTools', sessionId: chatId, requestId: 'picker-request' });
    await waitFor(() => messages.some(message => message.type === 'toolCatalog' && message.requestId === 'picker-request'));
    const catalog = messages.find(message => message.type === 'toolCatalog' && message.requestId === 'picker-request').catalog;
    assert.deepEqual(catalog.filter((tool: any) => tool.group === 'Built-in tools').map((tool: any) => tool.label),
      ['read', 'edit', 'write', 'grep', 'find', 'ls']);
    assert.deepEqual(catalog.filter((tool: any) => tool.group === 'MCP / fixture').map((tool: any) => tool.label), ['echo', 'secret-check']);
    assert.equal((await readFile(callLog, 'utf8')).trim().split('\n').length, 1);

    // Invalid discovery settings produce a completed catalog response and do not poison later sends.
    const validServers = config.mcpServers;
    config.mcpServers = [{ id: 'invalid', command: null }];
    receive({ type: 'discoverTools', sessionId: chatId, requestId: 'invalid-picker' });
    await waitFor(() => messages.some(message => message.type === 'toolCatalog' && message.requestId === 'invalid-picker'));
    assert.ok(messages.find(message => message.type === 'toolCatalog' && message.requestId === 'invalid-picker').statuses.discovery);
    config.mcpServers = validServers;

    // A live selection change cancels the real approval and a stale approval cannot dispatch it.
    toolRound = 0;
    receive({ type: 'send', sessionId: chatId, text: 'Choose only echo', images: [], enabledTools: [toolAlias('fixture', 'echo')] });
    await waitFor(() => pendingCard()?.kind === 'tool');
    const disabledCard = pendingCard(), activeTurn = latestState().session.turns.at(-1);
    assert.deepEqual(modelTools.at(-1), [toolAlias('fixture', 'echo')]);
    receive({ type: 'turnTools', sessionId: 'other-chat', turnId: activeTurn.id, enabledTools: [] });
    receive({ type: 'turnTools', sessionId: chatId, turnId: 'other-turn', enabledTools: [] });
    assert.equal(pendingCard().id, disabledCard.id);
    receive({ type: 'turnTools', sessionId: chatId, turnId: activeTurn.id, enabledTools: [] });
    await waitFor(() => !latestState().running && latestState().session.turns.at(-1)?.status === 'complete');
    receive({ type: 'approvalReply', sessionId: chatId, id: disabledCard.id, decision: 'once' });
    assert.equal(latestState().session.turns.at(-1).parts.find((part: any) => part.kind === 'tool').status, 'cancelled');
    assert.deepEqual(latestState().session.turns.at(-1).enabledTools, []);
    assert.deepEqual(modelTools.at(-1), []);
    assert.equal((await readFile(callLog, 'utf8')).trim().split('\n').length, 1);

    // All-off turns skip MCP startup and reject even a provider that invents a disabled call.
    toolRound = 0;
    receive({ type: 'send', sessionId: chatId, text: 'No tools', images: [], enabledTools: [] });
    await waitFor(() => latestState().session.turns.at(-1)?.text === 'No tools'
      && latestState().session.turns.at(-1)?.status === 'complete');
    assert.deepEqual(modelTools.at(-1), []);
    assert.deepEqual(latestState().serverStatus, {});
    assert.equal(latestState().session.turns.at(-1).parts.find((part: any) => part.kind === 'tool').status, 'denied');
    assert.equal((await readFile(callLog, 'utf8')).trim().split('\n').length, 1);

    toolRound = 0;
    receive({ type: 'send', text: 'Stop while awaiting approval', images: [] });
    await waitFor(() => pendingCard()?.kind === 'tool');
    const cancelledId = pendingCard().id;
    receive({ type: 'stop' });
    await waitFor(() => latestState()?.session.turns.at(-1)?.status === 'stopped');
    assert.equal(latestState().session.turns.at(-1).parts.find((part: any) => part.kind === 'tool').status, 'cancelled');
    receive({ type: 'approvalReply', id: cancelledId, decision: 'chat' });
    assert.equal((await readFile(callLog, 'utf8')).trim().split('\n').length, 1);

    config.reviewerModel = 'reviewer-test'; config.reviewerEndpointUrl = profile.endpointUrl; config.reviewerApiMode = 'responses';
    await registered.setApiKey(true);
    assert.equal(h.secrets.get(profileSecretKey({ credentialId: 'reviewer', endpointUrl: profile.endpointUrl }).replace('aigent.profile.', 'aigent.reviewer.')), 'private-test-key');
    assert.equal(latestState().reviewerApiKeySet, true);
    assert.ok(!JSON.stringify(messages).includes('private-test-key'));
    receive({ type: 'permissionMode', mode: 'auto' }); await waitFor(() => latestState().permissionMode === 'auto');
    assert.equal(config.permissionMode, 'auto');
    assert.deepEqual(permissionWrites.at(-1), { value: 'auto', target: 'user' });
    toolRound = 0;
    receive({ type: 'send', text: 'Use the reviewer to echo the requested text', images: [] });
    await waitFor(() => latestState()?.session.turns.at(-1)?.status === 'complete');
    const autoPart = latestState().session.turns.at(-1).parts.find((part: any) => part.kind === 'tool');
    assert.equal(autoPart.permission.method, 'auto'); assert.equal(autoPart.permission.review.assessment.risk, 'low');
    assert.equal(reviewerCalls, 1); assert.equal((await readFile(callLog, 'utf8')).trim().split('\n').length, 2);
    reviewerRisk = 'med'; toolRound = 0;
    receive({ type: 'send', text: 'Use the reviewer again', images: [] });
    await waitFor(() => pendingCard()?.kind === 'tool');
    assert.equal(pendingCard().review.assessment.risk, 'med');
    assert.deepEqual(pendingCard().review.assessment, {
      risk: 'med', explanation: 'The tool performs the requested operation.'
    });
    assert.equal((await readFile(callLog, 'utf8')).trim().split('\n').length, 2);
    receive({ type: 'approvalReply', id: pendingCard().id, decision: 'reject' });
    await waitFor(() => latestState()?.session.turns.at(-1)?.status === 'complete');
    const rejected = latestState().session.turns.at(-1).parts.find((part: any) => part.kind === 'tool');
    assert.equal(rejected.status, 'rejected'); assert.equal(rejected.permission.review.assessment.risk, 'med');
    assert.equal(reviewerCalls, 2); assert.equal((await readFile(callLog, 'utf8')).trim().split('\n').length, 2);

    config.reviewerModel = ''; reviewerRisk = 'low'; toolRound = 0;
    const turnsBeforeInheritance = latestState().session.turns.length;
    receive({ type: 'send', text: 'Use the chat model as the reviewer', images: [] });
    await waitFor(() => latestState()?.session.turns.length === turnsBeforeInheritance + 1
      && latestState().session.turns.at(-1)?.status === 'complete');
    assert.equal(latestState().session.turns.at(-1).parts.find((part: any) => part.kind === 'tool').permission.method, 'auto');
    assert.equal(reviewerCalls, 3); assert.equal((await readFile(callLog, 'utf8')).trim().split('\n').length, 3);

    // Two real MCP connections wait independently, and review evidence follows the originating chat.
    parallelTools = true;
    receive({ type: 'newChat' });
    const beforeParallel = latestState().session.id;
    await waitFor(() => latestState().session.id !== beforeParallel);
    const approvalA = latestState().session.id;
    assert.equal(latestState().permissionMode, 'auto');
    receive({ type: 'permissionMode', sessionId: approvalA, mode: 'normal' });
    await waitFor(() => latestState().permissionMode === 'normal' && config.permissionMode === 'normal');
    assert.equal(registered.approvals.mode(chatId, 'normal'), 'auto');
    receive({ type: 'send', sessionId: approvalA, text: 'reviewer alpha', images: [] });
    await waitFor(() => registered.approvals.cards.some((card: any) => card.chatId === approvalA && card.kind === 'tool'));
    receive({ type: 'newChat' });
    await waitFor(() => latestState().session.id !== approvalA);
    const approvalB = latestState().session.id;
    assert.equal(latestState().permissionMode, 'normal');
    receive({ type: 'send', sessionId: approvalB, text: 'reviewer beta', images: [] });
    await waitFor(() => registered.approvals.cards.some((card: any) => card.chatId === approvalB && card.kind === 'tool'));
    const cardB = registered.approvals.cards.find((card: any) => card.chatId === approvalB);
    assert.equal(registered.approvals.cards.length, 2);
    receive({ type: 'approvalReply', sessionId: approvalA, id: cardB.id, decision: 'chat' });
    await new Promise(resolveWait => setImmediate(resolveWait));
    assert.equal(registered.approvals.cards.find((card: any) => card.chatId === approvalB).id, cardB.id);
    receive({ type: 'permissionMode', sessionId: approvalA, mode: 'auto' });
    await waitFor(() => !registered.chats.get(approvalA).controller);
    assert.equal(latestState().session.id, approvalB);
    assert.equal(latestState().running, true);
    assert.equal(registered.approvals.cards.find((card: any) => card.chatId === approvalB).id, cardB.id);
    assert.deepEqual(reviewInputs.at(-1).userRequests.map((request: any) => request.text), ['reviewer alpha']);
    assert.equal((await readFile(callLog, 'utf8')).trim().split('\n').length, 4);
    receive({ type: 'stop', sessionId: approvalB });
    await waitFor(() => !registered.chats.get(approvalB).controller);
    assert.equal(registered.chats.get(approvalB).session.turns[0].status, 'stopped');
    assert.equal(registered.approvals.cards.length, 0);

    // Controlled streams expose overlap and cancellation without spending API credits.
    config.mcpServers = {}; toolScenario = false; holdResponses = true;
    await registered.newChat();
    const chatA = latestState().session.id;
    assert.equal(latestState().session.workspaceInstructions.text, 'Updated project guidance.');
    receive({ type: 'send', sessionId: chatA, text: 'stream alpha', images: [] });
    await waitFor(() => held.length === 1);
    held[0]!.emit('Alpha partial');
    receive({ type: 'newChat' }); await waitFor(() => latestState().session.id !== chatA);
    const chatB = latestState().session.id;
    receive({ type: 'send', sessionId: chatB, text: 'stream beta', images: [] });
    await waitFor(() => held.length === 2);
    held[1]!.emit('Beta partial');
    await waitFor(() => messages.some(message => message.type === 'turnUpdate' && message.sessionId === chatA));
    assert.equal(latestState().session.id, chatB);
    assert.equal(latestState().sessions.filter((session: any) => session.running).length, 2);
    assert.equal(registered.chats.get(chatA).session.turns[0].status, 'running');
    assert.equal(registered.chats.get(chatB).session.turns[0].status, 'running');
    assert.deepEqual(held[1]!.body.input.filter((item: any) => item.role === 'user').map((item: any) => item.content[0].text), [
      `Workspace instructions (${join(workspace, 'agents.md')}):\n\nUpdated project guidance.`, 'stream beta'
    ]);

    // Background summaries carry bounded live text and retain elapsed time while the same part streams.
    const liveSummary = () => messages.filter(message => message.type === 'chatActivity').at(-1)?.sessions.find((session: any) => session.id === chatA);
    await waitFor(() => liveSummary()?.activityText === 'Alpha partial');
    const stepStartedAt = liveSummary().stepStartedAt;
    assert.equal(typeof stepStartedAt, 'number');
    held[0]!.emit(' ' + 'x'.repeat(220) + ' latest text');
    await waitFor(() => liveSummary()?.activityText?.endsWith('latest text'));
    assert.ok(liveSummary().activityText.length <= 200);
    assert.equal(liveSummary().stepStartedAt, stepStartedAt);

    receive({ type: 'send', sessionId: chatB, text: 'overlap in same chat', images: [] });
    await waitFor(() => messages.some(message => message.type === 'notice' && message.text.includes('before sending another')));
    assert.equal(held.length, 2);
    receive({ type: 'deleteSession', id: chatA });
    await waitFor(() => messages.some(message => message.type === 'notice' && message.text.includes('before deleting')));
    receive({ type: 'saveSettings', revision: 99, settings });
    await waitFor(() => messages.some(message => message.type === 'settingsSaveFailed' && message.revision === 99));

    // Reopening a live checkpoint must reuse the in-memory session without marking it stopped.
    receive({ type: 'openSession', id: chatA }); await waitFor(() => latestState().session.id === chatA);
    assert.equal(latestState().session.turns[0].status, 'running');
    receive({ type: 'openSession', id: chatB }); await waitFor(() => latestState().session.id === chatB);
    receive({ type: 'stop', sessionId: chatA });
    await waitFor(() => !registered.chats.get(chatA).controller);
    assert.equal(held[0]!.signal.aborted, true); assert.equal(held[1]!.signal.aborted, false);
    assert.equal(registered.chats.get(chatA).session.turns[0].status, 'stopped');
    held[1]!.emit(' still going');

    await registered.newChat();
    const selectedChat = latestState().session.id;
    held[1]!.finish('Beta completed');
    await waitFor(() => !registered.chats.get(chatB).controller);
    assert.equal(latestState().session.id, selectedChat);
    assert.equal(h.workspaceState.get('activeSession'), selectedChat);
    const activity = messages.filter(message => message.type === 'chatActivity').at(-1);
    assert.equal(activity.sessions.find((session: any) => session.id === chatB).unread, true);
    const savedA = JSON.parse(await readFile(join(sessions, `${chatA}.json`), 'utf8'));
    const savedB = JSON.parse(await readFile(join(sessions, `${chatB}.json`), 'utf8'));
    assert.equal(savedA.turns[0].status, 'stopped'); assert.equal(savedB.turns[0].status, 'complete');
    assert.ok(savedA.turns[0].parts.some((part: any) => part.text.startsWith('Alpha partial')));
    assert.ok(savedB.turns[0].parts.some((part: any) => part.text === 'Beta completed'));
    assert.equal(savedB.turns[0].usage.total, 15);
    receive({ type: 'openSession', id: chatB }); await waitFor(() => latestState().session.id === chatB);
    assert.equal(latestState().sessions.find((session: any) => session.id === chatB).unread, false);
    receive({ type: 'openSession', id: selectedChat }); await waitFor(() => latestState().session.id === selectedChat);

    // All active runs stop and persist during shutdown; restart restores the selected chat.
    receive({ type: 'send', sessionId: selectedChat, text: 'shutdown one', images: [] });
    await waitFor(() => held.length === 3);
    await registered.newChat();
    const shutdownChat = latestState().session.id;
    receive({ type: 'send', sessionId: shutdownChat, text: 'shutdown two', images: [] });
    await waitFor(() => held.length === 4);

    // ALWAYS changes only the live chat; restarting restores the remembered Auto default.
    const writesBeforeAuto = permissionWrites.length;
    receive({ type: 'permissionMode', sessionId: shutdownChat, mode: 'auto' });
    await waitFor(() => latestState().permissionMode === 'auto' && config.permissionMode === 'auto'
      && permissionWrites.length === writesBeforeAuto + 1);
    const writesBeforeAlways = permissionWrites.length;
    receive({ type: 'permissionMode', sessionId: shutdownChat, mode: 'always' });
    await waitFor(() => latestState().permissionMode === 'always');
    assert.equal(permissionWrites.length, writesBeforeAlways);
    assert.equal(config.permissionMode, 'auto');
    await deactivate();
    assert.equal(held[2]!.signal.aborted, true); assert.equal(held[3]!.signal.aborted, true);
    for (const id of [selectedChat, shutdownChat]) {
      const saved = JSON.parse(await readFile(join(sessions, `${id}.json`), 'utf8'));
      assert.equal(saved.turns[0].status, 'stopped');
    }
    await rm(join(workspace, 'agents.md'));
    activate();
    const stateCount = messages.filter(message => message.type === 'state').length;
    receive({ type: 'ready' });
    await waitFor(() => messages.filter(message => message.type === 'state').length > stateCount);
    assert.equal(latestState().session.id, shutdownChat); assert.equal(latestState().running, false);
    assert.equal(latestState().session.workspaceInstructions.text, 'Updated project guidance.');
    assert.equal(latestState().permissionMode, 'auto');

    // Normal also persists, and temporary ALWAYS never becomes the new-chat default.
    receive({ type: 'permissionMode', mode: 'normal' });
    await waitFor(() => latestState().permissionMode === 'normal' && config.permissionMode === 'normal');
    receive({ type: 'permissionMode', mode: 'always' });
    await waitFor(() => latestState().permissionMode === 'always');
    await registered.newChat();
    assert.equal(latestState().permissionMode, 'normal');
    await deactivate();
    activate();
    const normalStateCount = messages.filter(message => message.type === 'state').length;
    receive({ type: 'ready' });
    await waitFor(() => messages.filter(message => message.type === 'state').length > normalStateCount);
    assert.equal(latestState().permissionMode, 'normal');
  } finally {
    await deactivate();
    globalThis.fetch = originalFetch;
    h.dispose();
    assert.equal(dirname(resolve(directory)), resolve(tmpdir())); assert.ok(basename(directory).startsWith('aigent-provider-'));
    await rm(directory, { recursive: true, force: true });
  }
});

test('Deleting the selected chat opens the next most recent chat, and a new chat only when none remain', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aigent-provider-delete-'));
  const h = fakeHost({ directory, user: { ...settings } });
  const provider = new ChatProvider(h.host) as any;
  provider.attach();
  try {
    const latestState = () => (h.messages as any[]).filter(message => message.type === 'state').at(-1);
    const stored = async () => (await readdir(h.host.sessionsPath)).filter(file => file.endsWith('.json')).length;
    const waitFor = async (predicate: () => boolean) => {
      for (let attempt = 0; attempt < 1000 && !predicate(); attempt++) await new Promise(resolveWait => setTimeout(resolveWait, 5));
    };
    await provider.sendState();
    const first = latestState().session.id;

    // Make two empty chats; the second is selected and is the most recent.
    await new Promise(resolveWait => setTimeout(resolveWait, 5));
    await provider.newChat();
    const second = latestState().session.id;
    assert.notEqual(second, first);
    assert.equal(await stored(), 2);

    // Deleting a selected new chat selects the earlier chat instead of making another new one.
    h.receive({ type: 'deleteSession', id: second });
    await waitFor(() => latestState().session.id !== second);
    assert.equal(latestState().session.id, first);
    assert.deepEqual(latestState().sessions.map((session: any) => session.id), [first]);
    assert.equal(await stored(), 1);

    // Deleting the last chat leaves a single new chat.
    h.receive({ type: 'deleteSession', id: first });
    await waitFor(() => latestState().session.id !== first);
    const replacement = latestState().session.id;
    assert.ok(![first, second].includes(replacement));
    assert.deepEqual(latestState().sessions.map((session: any) => session.id), [replacement]);
    assert.equal(await stored(), 1);
  } finally {
    await provider.shutdown();
    h.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

test('Lost Bash shells revoke the chat\'s grants and notify it; resetting a chat without a shell says so', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aigent-provider-shells-'));
  const h = fakeHost({ directory, user: { ...settings } });

  // A stub shell service: `running` decides whether a reset discards a shell.
  let running = false;
  let lost: ((chatId: string, notice: string) => void) | undefined;
  const shells: ShellSessions = {
    acquire: async () => { throw new Error('No shell in this test.'); },
    reset: () => { const had = running; running = false; if (had) lost?.(provider.currentChatId!, 'Bash shell state was lost.'); return had; },
    resetAll: () => undefined, dispose: () => undefined,
    onDidLoseState: listener => { lost = listener; return { dispose: () => { lost = undefined; } }; }
  };
  const provider = new ChatProvider({ ...h.host, shells }) as ChatProvider & { currentChatId?: string };
  provider.attach();
  try {
    await provider.sendState();
    const state = (h.messages as any[]).filter(message => message.type === 'state').at(-1);
    provider.currentChatId = state.session.id;
    const notices = () => (h.messages as any[]).filter(message => message.type === 'notice').map(message => message.text);

    // Without a shell the reset explains that nothing was running.
    await provider.resetTerminal();
    assert.match(notices().at(-1), /no running Bash shell/);

    // With a shell, the loss notice comes from the shell service, exactly once.
    running = true;
    const before = notices().length;
    await provider.resetTerminal();
    assert.deepEqual(notices().slice(before), ['Bash shell state was lost.']);
  } finally {
    await provider.shutdown();
    h.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
