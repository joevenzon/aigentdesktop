import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import { profile, settings, png } from './helpers';
import { zeroUsage } from '../src/types';

const chatScript = buildSync({ entryPoints: ['media/app.js'], bundle: true, platform: 'browser', format: 'iife', target: 'es2022', write: false }).outputFiles[0]!.text;

test('Composer model and effort selectors use chat choices, await acknowledgement, and remain independent of background chats', () => {
  const { dom, send, state, get, messages } = view();
  const first = { ...settings, id: 'first', name: 'First', credentialId: 'first', supportedReasoningEfforts: ['none', 'high'] };
  const second = { ...first, id: 'second', name: '<img src=x>', model: 'second-model', supportedReasoningEfforts: ['medium', 'max'], reasoningEffort: 'max' };
  const configured = { ...state, settings: { ...settings, modelProfiles: [first, second], defaultProfileId: 'first' }, activeProfileId: 'first', activeEffort: 'none' };
  const model = get('modelSelector') as HTMLSelectElement, effort = get('effortSelector') as HTMLSelectElement;
  try {
    send({ ...configured, anyRunning: true });
    assert.equal(model.disabled, false); assert.equal(effort.disabled, false);
    assert.deepEqual(Array.from(effort.options, option => option.value), ['off', 'none', 'high']);
    assert.equal(effort.value, 'none');
    assert.equal(model.querySelector('img'), null);

    model.value = 'second'; model.dispatchEvent(new dom.window.Event('change'));
    assert.deepEqual({ ...messages.at(-1) }, { type: 'modelSelection', sessionId: 'session1', profileId: 'second' });
    assert.equal((get('sendButton') as HTMLButtonElement).disabled, true);
    send({ ...configured, activeProfileId: 'second', activeEffort: 'max' });
    assert.equal(model.value, 'second'); assert.equal(effort.value, 'max');
    assert.deepEqual(Array.from(effort.options, option => option.value), ['off', 'medium', 'max']);
    effort.value = 'off'; effort.dispatchEvent(new dom.window.Event('change'));
    assert.deepEqual({ ...messages.at(-1) }, { type: 'modelSelection', sessionId: 'session1', profileId: 'second', effort: 'off' });
    send({ ...configured, activeProfileId: 'second', activeEffort: 'off', running: true });
    assert.equal(model.disabled, true); assert.equal(effort.disabled, true);

    send({ ...configured, session: { ...state.session, id: 'another-chat' }, activeProfileId: 'first', activeEffort: 'high' });
    assert.equal(model.value, 'first'); assert.equal(effort.value, 'high');
    assert.equal(model.disabled, false);
    send({ ...configured, settings: { ...configured.settings, modelProfiles: [{ ...first, supportedReasoningEfforts: [], reasoningEffort: 'off' }] }, activeEffort: 'off' });
    assert.equal(effort.hidden, true);
  } finally { dom.window.close(); }
});

test('Profile editor saves separate model controls, adds and removes profiles, and retains invalid edits during navigation', () => {
  const { dom, send, state, get, messages } = view();
  const first = { id: 'default', name: 'Default', credentialId: 'default', endpointUrl: profile.endpointUrl,
    apiMode: profile.apiMode, model: profile.model, temperature: null, maxContextTokens: null,
    reasoningEffort: 'medium', reasoningSummary: true, supportedReasoningEfforts: ['medium', 'high', 'max'] };
  const second = { ...first, id: 'second', name: 'Second', model: 'second-model', credentialId: 'second' };
  let configured: any = { ...state, settings: { ...settings, modelProfiles: [first, second] }, profileKeys: { default: true, second: false } };
  const form = dom.window.document.getElementById('settingsForm') as HTMLFormElement;
  const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement;
  const editor = get('profileEditor') as HTMLSelectElement;
  const acknowledge = () => {
    const seen = new Set<number>();
    for (let i = 0; i < 5; i++) {
      const save = [...messages].reverse().find(message => message.type === 'saveSettings');
      if (!save || seen.has(save.revision)) return;
      seen.add(save.revision); configured = { ...configured, settings: save.settings };
      send(configured); send({ type: 'settingsSaved', revision: save.revision });
    }
  };
  const edit = (name: string, value: string) => {
    field(name).value = value; field(name).dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  };
  try {
    send(configured); get('settingsButton').click();
    editor.value = 'second'; editor.dispatchEvent(new dom.window.Event('change', { bubbles: true })); acknowledge();
    assert.equal(field('model').value, 'second-model');
    edit('model', 'updated-second');
    const save = messages.at(-1);
    assert.equal(save.settings.modelProfiles[0].model, profile.model);
    assert.equal(save.settings.modelProfiles[1].model, 'updated-second');
    assert.equal(save.settings.model, undefined); acknowledge();
    get('keyButton').click(); assert.equal(messages.at(-1).profileId, 'second');

    // The supported list shows the saved names and accepts provider-specific names as typed.
    assert.equal(field('supportedReasoningEfforts').value, 'medium, high, max');
    edit('supportedReasoningEfforts', ' high, xhigh,, high ');
    assert.deepEqual(Array.from(messages.at(-1).settings.modelProfiles[1].supportedReasoningEfforts), ['high', 'xhigh']);
    const defaultEffort = form.elements.namedItem('reasoningEffort') as HTMLSelectElement;
    assert.deepEqual(Array.from(defaultEffort.options, option => option.textContent), ['Provider default', 'High', 'Extra high']);
    acknowledge();

    // Invalid names report an error without saving the edited list.
    const saves = messages.length;
    edit('supportedReasoningEfforts', 'high, off');
    assert.equal(get('settingsError').hidden, false); assert.equal(messages.length, saves);

    // Unsupported default efforts reset to omission before the profile is saved.
    edit('supportedReasoningEfforts', 'max');
    assert.deepEqual(Array.from(messages.at(-1).settings.modelProfiles[1].supportedReasoningEfforts), ['max']);
    assert.equal(messages.at(-1).settings.modelProfiles[1].reasoningEffort, 'off'); acknowledge();

    get('addProfile').click(); acknowledge();
    assert.equal(editor.options.length, 3);
    const addedId = editor.value;
    assert.notEqual(addedId, 'second');
    edit('profileName', 'Renamed profile'); acknowledge();
    assert.equal(editor.value, addedId); assert.equal(editor.selectedOptions[0]!.textContent, 'Renamed profile');

    edit('profileName', '');
    editor.value = 'default'; editor.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.equal(editor.value, addedId); assert.equal(field('profileName').value, '');
    edit('profileName', 'Corrected'); acknowledge();
    get('removeProfile').click(); acknowledge();
    assert.equal(editor.options.length, 2); assert.equal(editor.value, 'default');
    assert.ok(!messages.at(-1).settings?.modelProfiles.some((profile: any) => profile.id === addedId));
  } finally { dom.window.close(); }
});

test('Changed files appear above the composer, open diffs, and remain isolated between chats', () => {
  const { dom, send, state, get, messages } = view();
  try {
    assert.equal(get('fileChanges').hidden, true);
    const files = [{ id: 'tracked', path: 'src/a.ts', added: 7, removed: 2 },
      { id: 'unsafe', path: 'other/<img src=x>.ts', added: 1, removed: 0 }];
    send({ ...state, fileChanges: files });
    assert.equal(get('fileChanges').hidden, false);
    assert.equal(get('fileChangesTitle').textContent, 'Changed files (2)');
    assert.equal(get('fileChangesList').querySelectorAll('button').length, 2);
    assert.equal(get('fileChangesList').querySelector('img'), null);
    const row = get('fileChangesList').querySelector('button')!;
    assert.match(row.textContent!, /a.ts.*src.*\+7.*-2/);
    assert.equal(get('fileChanges').parentElement, get('composerArea'));
    assert.ok(get('fileChanges').compareDocumentPosition(get('composer')) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
    row.click();
    assert.deepEqual({ ...messages.at(-1) }, { type: 'openFileDiff', sessionId: 'session1', id: 'tracked' });

    send({ type: 'fileChanges', sessionId: 'background', files: [] });
    assert.equal(get('fileChangesList').childElementCount, 2);
    send({ type: 'fileChanges', sessionId: state.session.id, files: [files[0]] });
    assert.equal(get('fileChangesList').childElementCount, 1);
    send({ ...state, session: { ...state.session, id: 'second' } });
    assert.equal(get('fileChanges').hidden, true);
    send({ ...state, fileChanges: files });
    assert.equal(get('fileChangesList').childElementCount, 2);
    send({ type: 'fileChanges', sessionId: state.session.id, files: [] });
    assert.equal(get('fileChanges').hidden, true);
  } finally { dom.window.close(); }
});

test('Workspace instructions appear before user messages and preserve safe, expandable text', () => {
  const { dom, send, state, get, messages } = view();
  try {
    const workspaceInstructions = { path: '/project/agents.md', text: 'Use SVN.\n<script>unsafe()</script>' };
    const withInstructions = { ...state, session: { ...state.session, workspaceInstructions } };
    send(withInstructions);

    const details = get('messages').firstElementChild as HTMLDetailsElement;
    assert.ok(details.classList.contains('workspace-instructions'));
    assert.equal(details.open, false);
    assert.equal(details.querySelector('pre')!.textContent, workspaceInstructions.text);
    assert.equal(details.querySelector('script'), null);
    details.open = true;
    send(withInstructions);
    assert.equal((get('messages').firstElementChild as HTMLDetailsElement).open, true);

    // Guidance is visible in an empty chat without creating a user turn or submitting a request.
    send({ ...withInstructions, session: { ...withInstructions.session, turns: [] } });
    assert.equal(get('messages').querySelectorAll('.turn').length, 0);
    assert.ok(get('messages').querySelector('.workspace-instructions'));
    assert.ok(!messages.some(message => message.type === 'send'));

    send(state);
    assert.equal(get('messages').querySelector('.workspace-instructions'), null);
  } finally { dom.window.close(); }
});

test('Per-turn picker discovers grouped tools, remembers granular selections, and sends the selected allowlist', () => {
  const { dom, send, state, get, messages, stored } = view();
  try {
    const catalog = [
      { name: 'bash', label: 'bash', group: 'Built-in tools', description: 'Run commands' },
      { name: 'read_alias', label: '<img src=x>read', group: 'MCP / files', description: '<script>untrusted</script>' },
      { name: 'write_alias', label: 'write', group: 'MCP / files', description: 'Write files' }
    ];
    get('toolsButton').click();
    const request = messages.at(-1);
    assert.equal(request.type, 'discoverTools'); assert.equal(request.sessionId, state.session.id);
    assert.equal((get('sendButton') as HTMLButtonElement).disabled, true);
    send({ ...request, type: 'toolCatalog', catalog, statuses: { files: '3 commands ready' } });
    assert.equal((get('sendButton') as HTMLButtonElement).disabled, false);
    assert.equal(get('toolPickerList').querySelectorAll('fieldset').length, 2);
    assert.equal(get('toolPickerList').querySelector('img, script'), null);

    (get('toolPickerList').querySelector('input[value="write_alias"]') as HTMLInputElement).click();
    assert.deepEqual(Array.from(stored().lastEnabledTools), ['bash', 'read_alias']);
    assert.equal(stored().drafts.session1.enabledTools, undefined);
    assert.equal(get('toolsButton').textContent, 'Tools: 2');
    get('disableAllTools').click();
    assert.deepEqual(Array.from(stored().lastEnabledTools), []);
    get('enableAllTools').click();
    assert.equal(stored().lastEnabledTools, undefined);

    // Group heading checkboxes switch a whole server and show a mixed state for partial selections.
    const groupToggle = (name: string) => get('toolPickerList').querySelector(`input[data-group="${name}"]`) as HTMLInputElement;
    assert.equal(groupToggle('MCP / files').checked, true);
    groupToggle('MCP / files').click();
    assert.deepEqual(Array.from(stored().lastEnabledTools), ['bash']);
    assert.equal(groupToggle('MCP / files').checked, false); assert.equal(groupToggle('MCP / files').indeterminate, false);
    (get('toolPickerList').querySelector('input[value="read_alias"]') as HTMLInputElement).click();
    assert.equal(groupToggle('MCP / files').indeterminate, true);
    groupToggle('MCP / files').click();
    assert.deepEqual(Array.from(stored().lastEnabledTools).sort(), ['bash', 'read_alias', 'write_alias']);
    assert.equal(groupToggle('MCP / files').checked, true); assert.equal(groupToggle('MCP / files').indeterminate, false);
    get('enableAllTools').click();

    (get('toolPickerList').querySelector('input[value="bash"]') as HTMLInputElement).click();
    (get('prompt') as HTMLTextAreaElement).value = 'Use files';
    get('composer').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    assert.equal(messages.at(-1).type, 'send');
    assert.deepEqual(Array.from(messages.at(-1).enabledTools), ['read_alias', 'write_alias']);
    assert.equal(get('toolPicker').hidden, true);
  } finally { dom.window.close(); }
});

test('The last tool selection carries across chats, new drafts, and reloads, is replaced by forks, and ignores stale discovery', () => {
  const { dom, send, state, get, messages, stored } = view();
  try {
    get('toolsButton').click(); const request = messages.at(-1);
    get('disableAllTools').click();
    assert.equal(messages.at(-1).type, 'cancelToolDiscovery');
    get('closeToolPicker').click();

    // Other chats and cleared drafts keep the remembered selection.
    const second = { ...state.session, id: 'second', turns: [] };
    send({ ...state, session: second });
    assert.equal(get('toolsButton').textContent, 'Tools: Off');
    send({ type: 'toolCatalog', sessionId: state.session.id, requestId: request.requestId, catalog: [{ name: 'stale' }] });
    assert.equal(get('toolPicker').hidden, true);
    send({ type: 'draft', sessionId: second.id, text: '', images: [] });
    assert.equal(get('toolsButton').textContent, 'Tools: Off');
    send(state);
    assert.equal(get('toolsButton').textContent, 'Tools: Off');
    assert.deepEqual(Array.from(stored().lastEnabledTools), []);

    // A fork adopts its turn's selection, including "All", and that becomes the remembered value.
    send({ ...state, session: second });
    send({ type: 'draft', sessionId: second.id, forked: true, text: 'Forked', images: [], enabledTools: ['read_alias'] });
    assert.equal(get('toolsButton').textContent, 'Tools: 1');
    assert.deepEqual(Array.from(stored().lastEnabledTools), ['read_alias']);
    send(state);
    assert.equal(get('toolsButton').textContent, 'Tools: 1');
    send({ type: 'draft', sessionId: second.id, forked: true, text: 'Forked', images: [] });
    assert.equal(get('toolsButton').textContent, 'Tools: All');
    assert.equal(stored().lastEnabledTools, undefined);
  } finally { dom.window.close(); }

  // A reloaded page starts from the saved selection.
  const reloaded = view(undefined, { lastEnabledTools: ['bash'] });
  try {
    reloaded.send(reloaded.state);
    assert.equal(reloaded.get('toolsButton').textContent, 'Tools: 1');
  } finally { reloaded.dom.window.close(); }
});

test('Sent turns expose recorded tools and live turns send changes with chat and turn identity', () => {
  const { dom, send, state, get, messages } = view();
  try {
    const turn = { ...state.session.turns[0]!, enabledTools: ['bash'], availableTools: [
      { name: 'bash', label: 'bash', group: 'Built-in tools', description: 'Run Bash' },
      { name: 'read_alias', label: 'read', group: 'MCP / files', description: 'Read' }
    ] };
    send({ ...state, session: { ...state.session, turns: [turn] } });
    (get('messages').querySelector('.turn-tools-button') as HTMLButtonElement).click();
    assert.equal(get('toolPickerList').querySelectorAll('input:disabled').length, 4);
    assert.match(get('toolPickerHint').textContent!, /Fork & edit/);
    get('closeToolPicker').click();

    send({ ...state, running: true, session: { ...state.session, turns: [{ ...turn, status: 'running' }] } });
    (get('messages').querySelector('.turn-tools-button') as HTMLButtonElement).click();
    assert.equal(get('toolPickerList').querySelectorAll('input:disabled').length, 0);
    get('disableAllTools').click();
    assert.deepEqual(JSON.parse(JSON.stringify(messages.at(-1))), {
      type: 'turnTools', sessionId: state.session.id, turnId: turn.id, enabledTools: []
    });
    assert.equal(get('messages').querySelector('.turn-tools-button')!.textContent, 'Tools: Off');
    send({ type: 'turnUpdate', sessionId: state.session.id, turn: { id: turn.id, parts: [], status: 'complete' } });
    assert.equal((get('disableAllTools') as HTMLButtonElement).disabled, true);
  } finally { dom.window.close(); }
});

test('Bash status, completion context, and terminal actions stay attached to the selected chat', () => {
  const { dom, send, state, get, messages } = view();
  try {
    const context = { shellPath: '<script>bash</script>', host: 'linux', generation: 'host-generation', startupRequired: true,
      initialDirectory: '/workspace', persistent: true };
    send({ ...state, bashStatus: 'Ready: bash on linux', toolCount: 1, shellNotice: 'Reopened chats start fresh.', approvalCards: [{
      id: 'bash-card', chatId: state.session.id, kind: 'tool', serverId: '@builtin', toolName: 'bash', arguments: { command: 'pwd' },
      source: { kind: 'builtin', id: 'bash', context }
    }] });
    assert.match(get('bashStatus').textContent!, /on linux/);
    assert.match(get('bashStatus').title, /1 tools/);
    assert.match(get('bashStatus').title, /start fresh/);
    assert.match(get('approvals').textContent!, /host-generation/);
    assert.equal(get('approvals').querySelector('script'), null);
    for (const type of ['resetTerminal', 'closeChat']) {
      get(type).click();
      assert.deepEqual({ ...messages.at(-1) }, { type, sessionId: state.session.id });
    }

    // Chat lifecycle controls are available only while viewing the chat.
    assert.equal(get('closeChat').hidden, false);
    get('settingsButton').click();
    assert.equal(get('closeChat').hidden, true);
    get('closeSettings').click();
    assert.equal(get('closeChat').hidden, false);
  } finally { dom.window.close(); }
});

test('Approval cards follow chat messages, render text safely, and send chat identity, ID, and decision', () => {
  const { dom, send, state, get, messages } = view();
  try {
    const card = { id: 'host-id', chatId: 'session1', turnId: 'turn1', kind: 'tool',
      serverId: '<img src=x onerror=alert(1)>', toolName: 'write', arguments: { token: 'private', path: '<script>alert(1)</script>' },
      redactedArguments: { token: '[redacted]', path: '<script>alert(1)</script>' }, scope: 'Exact matching calls',
      trace: [{ source: 'User', selector: '*', action: 'ask' }] };
    send({ ...state, running: true, permissionMode: 'always', approvalCards: [card] });
    const approval = get('approvals').querySelector('.approval-card')!;
    assert.equal(get('messages').nextElementSibling, get('approvals'));
    assert.ok(get('messages').compareDocumentPosition(approval) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
    assert.equal(approval.closest('#messages'), null);
    assert.equal(approval.querySelector('script, img'), null);
    assert.ok(approval.querySelector('pre')!.textContent!.includes('[redacted]'));
    assert.ok(!approval.querySelector('pre')!.textContent!.includes('private'));
    assert.equal(approval.querySelector('details')!.open, false);
    assert.ok(approval.querySelector('details')!.textContent!.includes('private'));
    assert.equal(get('permissionMode').textContent, 'Approval: ALWAYS');
    const once = approval.querySelector('button') as HTMLButtonElement;
    assert.equal(once.disabled, false); once.click();
    assert.deepEqual({ ...messages.at(-1) }, { type: 'approvalReply', sessionId: 'session1', id: 'host-id', decision: 'once' });
    assert.ok([...approval.querySelectorAll('button')].every(button => button.disabled));
    send({ type: 'approvals', cards: [] }); assert.equal(get('approvals').childElementCount, 0);
    get('permissionMode').click();
    get('permissionPicker').querySelector<HTMLInputElement>('input[value="normal"]')!.click();
    assert.deepEqual({ ...messages.at(-1) }, { type: 'permissionMode', sessionId: 'session1', mode: 'normal' });
    send({ type: 'approvals', cards: [{ ...card, kind: 'repeat' }] });
    assert.match(get('approvals').textContent!, /Continue once/);
    assert.match(get('approvals').textContent!, /Stop turn/);
    send({ type: 'turnUpdate', sessionId: 'session1', usage: zeroUsage(), turn: { ...state.session.turns[0], status: 'running',
      parts: [{ id: 'latest', kind: 'text', text: 'Checking the next tool call.' }] } });
    assert.match(get('messages').textContent!, /Checking the next tool call/);
    assert.ok(get('messages').compareDocumentPosition(get('approvals').querySelector('.approval-card')!) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
    send({ ...state, running: false, approvalCards: [] }); assert.equal(get('approvals').childElementCount, 0);
  } finally { dom.window.close(); }
});

test('Auto mode selection, reviewer settings, fallback assessments, and saved history render safely', () => {
  const { dom, send, state, get, messages } = view();
  try {
    const review = { assessment: { risk: 'high', explanation: 'This can delete the selected workspace files.' } };
    send({ ...state, permissionMode: 'auto', reviewerApiKeySet: true, settings: { ...settings, reviewerModel: 'reviewer-test' },
      approvalCards: [{ id: 'review-card', chatId: 'session1', kind: 'tool', serverId: 'files', toolName: 'delete', arguments: {}, scope: 'Once', review }] });
    assert.equal(get('permissionMode').textContent, 'Approval: Auto');
    assert.match(get('approvals').textContent!, /Risk: high/);
    assert.match(get('approvals').textContent!, /Why: This can delete the selected workspace files/);
    assert.doesNotMatch(get('approvals').textContent!, /Within your request|undefined/);
    assert.equal(get('approvals').querySelector('script'), null);
    assert.match(get('reviewerKeyStatus').textContent!, /saved securely/);
    const form = get('settingsForm') as HTMLFormElement;
    assert.equal((form.elements.namedItem('reviewerModel') as HTMLInputElement).value, 'reviewer-test');
    get('permissionMode').click();
    get('permissionPicker').querySelector('input[value="auto"]')!.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.deepEqual({ ...messages.at(-1) }, { type: 'permissionMode', sessionId: 'session1', mode: 'auto' });
    get('reviewerKeyButton').click(); assert.equal(messages.at(-1).type, 'setReviewerApiKey');
    form.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    assert.equal(messages.at(-1).settings.reviewerModel, 'reviewer-test');
    assert.equal(messages.at(-1).settings.reviewerTimeoutSeconds, 30);
    send({ type: 'approvals', cards: [{ id: 'error', chatId: 'session1', kind: 'tool', serverId: 'files', arguments: {}, review: { error: '<img> timed out' } }] });
    assert.match(get('approvals').textContent!, /Risk: unavailable/);
    assert.match(get('approvals').textContent!, /<img> timed out/);
    assert.equal(get('approvals').querySelector('img'), null);
    // Saved assessments from older versions can still display their risk without the retired fields.
    const savedReview = { assessment: { ...review.assessment, summary: '<script>Delete files</script>',
      within_user_request: false, reason: 'Outside the requested scope.' } };
    send({ type: 'turnUpdate', sessionId: 'session1', usage: zeroUsage(), turn: { ...state.session.turns[0],
      parts: [{ id: 'reviewed', kind: 'tool', name: 'files/delete', arguments: '{}', status: 'rejected', permission: { method: 'reject', trace: [], review: savedReview } }] } });
    assert.match(get('messages').textContent!, /Risk: high/);
    assert.match(get('messages').textContent!, /Why: This can delete the selected workspace files/);
    assert.doesNotMatch(get('messages').textContent!, /Within your request|undefined|<script>/);
    assert.equal(get('messages').querySelector('script'), null);
    assert.match(get('messages').textContent!, /Authorization: reject/);
  } finally { dom.window.close(); }
});

test('Approval picker shares the tool panel, restores focus, and sends modes for the selected chat', () => {
  const { dom, send, state, get, messages } = view();
  try {
    const picker = get('permissionPicker');
    const selected = () => picker.querySelector<HTMLInputElement>('input:checked')!;
    assert.equal(picker.hidden, true);
    get('permissionMode').click();
    assert.equal(picker.hidden, false);
    assert.equal(get('permissionMode').getAttribute('aria-expanded'), 'true');
    assert.equal(selected().value, 'normal');
    assert.equal(dom.window.document.activeElement, selected());

    // Every choice reaches the host with chat identity and reflects acknowledged state.
    for (const mode of ['auto', 'always', 'normal']) {
      picker.querySelector<HTMLInputElement>(`input[value="${mode}"]`)!.click();
      assert.deepEqual({ ...messages.at(-1) }, { type: 'permissionMode', sessionId: state.session.id, mode });
      send({ ...state, permissionMode: mode });
      assert.equal(selected().value, mode);
      assert.equal(get('permissionMode').dataset.mode, mode);
      assert.equal(picker.hidden, false);
    }

    // Escape, Close, and the trigger all dismiss without changing the mode.
    const messageCount = messages.length;
    selected().dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(picker.hidden, true);
    assert.equal(get('permissionMode').getAttribute('aria-expanded'), 'false');
    assert.equal(dom.window.document.activeElement, get('permissionMode'));
    get('permissionMode').click(); get('closePermissionPicker').click();
    assert.equal(picker.hidden, true);
    get('permissionMode').click(); get('permissionMode').click();
    assert.equal(picker.hidden, true);
    assert.equal(messages.length, messageCount);

    // Composer pickers exclude one another and do not survive navigation or submission.
    get('permissionMode').click(); get('toolsButton').click();
    assert.equal(picker.hidden, true); assert.equal(get('toolPicker').hidden, false);
    get('permissionMode').click();
    assert.equal(picker.hidden, false); assert.equal(get('toolPicker').hidden, true);
    get('settingsButton').click(); assert.equal(picker.hidden, true);
    get('closeSettings').click();
    send({ type: 'settingsSaved', revision: messages.at(-1).revision });
    get('permissionMode').click();
    send({ ...state, session: { ...state.session, id: 'second' }, permissionMode: 'auto' });
    assert.equal(picker.hidden, true);
    get('permissionMode').click();
    picker.querySelector<HTMLInputElement>('input[value="always"]')!.click();
    assert.deepEqual({ ...messages.at(-1) }, { type: 'permissionMode', sessionId: 'second', mode: 'always' });
    (get('prompt') as HTMLTextAreaElement).value = 'Hello';
    get('composer').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    assert.equal(picker.hidden, true);
    assert.equal(messages.at(-1).type, 'send');
  } finally { dom.window.close(); }
});

function view(clock?: { now: number }, saved: any = {}) {
  const dom = new JSDOM(readFileSync('media/index.html', 'utf8'), { runScripts: 'outside-only', url: 'https://chat.test/' });
  const messages: any[] = [];
  const intervals = new Map<number, () => void>();
  if (clock) {
    dom.window.Date.now = () => clock.now;
    let nextId = 0;
    (dom.window as any).setInterval = (callback: () => void) => { intervals.set(++nextId, callback); return nextId; };
    dom.window.clearInterval = id => { if (id !== undefined) intervals.delete(id); };
  }
  let stored = saved;
  (dom.window as any).structuredClone = structuredClone;
  // Stand in for the preload bridges: record what the page posts and deliver messages from the main process.
  let receive: (message: any) => void = () => assert.fail('The chat page did not register a message listener.');
  (dom.window as any).aigentChat = {
    postMessage: (message: any) => messages.push(message),
    onMessage: (listener: (message: any) => void) => { receive = listener; },
    getState: () => stored, setState: (value: any) => { stored = value; }
  };
  let viewer: (open: boolean) => void = () => undefined;
  (dom.window as any).aigentLayout = { onViewer: (listener: (open: boolean) => void) => { viewer = listener; }, setViewerBounds: () => undefined };
  (dom.window as any).ResizeObserver = class { observe() {} disconnect() {} };

  // Record app menu requests from the page's menu button.
  const menuRequests: { x: number; y: number }[] = [];
  (dom.window as any).aigentMenu = { open: (x: number, y: number) => menuRequests.push({ x, y }) };
  dom.window.eval(chatScript);
  const send = (data: any) => receive(data);
  const session = { id: 'session1', title: 'Chat', usage: zeroUsage(), turns: [{ id: 'turn1', text: '<img src=x onerror=alert(1)>', images: [{ name: 'pixel', dataUrl: png }],
    parts: [{ id: 'r', kind: 'reasoning', text: 'Summary' }, { id: 't', kind: 'tool', name: 'external tool', arguments: '{}', result: 'OK', status: 'done' }], usage: zeroUsage(), status: 'complete' }] };
  const state = { type: 'state', session, sessions: [{ id: 'session1', title: 'Chat', updatedAt: new Date().toISOString() }], settings, version: '1.2.3-test', running: false, apiKeySet: true, trusted: true, serverStatus: {} };
  send(state);
  const get = (id: string) => dom.window.document.getElementById(id)!;
  return { dom, messages, send, state, get, intervals, menuRequests, stored: () => stored, viewer: (open: boolean) => viewer(open),
    advance(ms: number) { if (clock) clock.now += ms; [...intervals.values()].forEach(callback => callback()); } };
}

test('Menu button asks the host for the app menu below the button and leaves chat history alone', () => {
  const { dom, get, menuRequests, messages } = view();
  try {
    const button = get('menuButton');
    button.getBoundingClientRect = () => ({ left: 8, top: 5, right: 33, bottom: 30, width: 25, height: 25, x: 8, y: 5, toJSON: () => ({}) });
    const posted = messages.length;
    button.click();
    assert.deepEqual(menuRequests, [{ x: 8, y: 30 }]);
    assert.equal(messages.length, posted);
    assert.equal(get('toggleHistory').getAttribute('aria-expanded'), 'true');
  } finally { dom.window.close(); }
});

test('History sidebar hides independently, restores its preference, and keeps background activity visible', () => {
  const { dom, send, state, get, stored } = view();
  let restored: ReturnType<typeof view> | undefined;
  try {
    const prompt = get('prompt') as HTMLTextAreaElement;
    prompt.value = 'Keep my draft'; prompt.dispatchEvent(new dom.window.Event('input'));
    assert.equal(dom.window.document.getElementById('activeChat'), null);
    assert.equal(dom.window.document.getElementById('historyButton'), null);
    assert.equal(dom.window.document.getElementById('toggleChat'), null);
    assert.ok(get('history').compareDocumentPosition(get('chat')) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING);

    // Hiding affects only the sidebar; chat controls and background counts in the header stay available.
    get('toggleHistory').focus(); get('toggleHistory').click();
    assert.equal(get('toggleHistory').getAttribute('aria-expanded'), 'false');
    assert.equal(get('history').hidden, true);
    assert.equal(get('historySplitter').hidden, true);
    assert.equal(get('chat').hidden, false);
    assert.equal(get('composerArea').hidden, false);
    assert.equal(get('closeChat').hidden, false);
    assert.equal(dom.window.document.activeElement, get('toggleHistory'));
    const sessions = [...state.sessions, { id: 'background', title: 'Background', running: true,
      awaitingApproval: true, updatedAt: state.sessions[0]!.updatedAt }];
    send({ type: 'chatActivity', sessions, anyRunning: true });
    assert.match(get('chatActivity').textContent!, /1 running · 1 awaiting approval/);
    assert.equal(get('history').hidden, true);
    assert.equal(prompt.value, 'Keep my draft');

    // Settings replace the conversation, not the sidebar, and the hidden preference survives recreation.
    prompt.dispatchEvent(new dom.window.Event('input'));
    get('settingsButton').click();
    assert.equal(get('settings').hidden, false); assert.equal(get('chat').hidden, true);
    assert.equal(get('composerArea').hidden, true); assert.equal(get('history').hidden, true);
    get('closeSettings').click();
    assert.equal(get('chat').hidden, false); assert.equal(get('history').hidden, true);
    restored = view(undefined, stored());
    assert.equal(restored.get('history').hidden, true);
    assert.equal((restored.get('prompt') as HTMLTextAreaElement).value, 'Keep my draft');

    // Showing picks up the latest activity without sending or selecting a chat.
    get('toggleHistory').click();
    assert.equal(get('toggleHistory').getAttribute('aria-expanded'), 'true');
    assert.equal(get('history').hidden, false); assert.equal(get('historySplitter').hidden, false);
    assert.match(get('runningSessionList').textContent!, /Background · Needs approval/);
    assert.equal(stored().historyExpanded, true);
  } finally { restored?.dom.window.close(); dom.window.close(); }
});

test('Pane splitters resize the sidebar within limits and save widths; the viewer slot shows only while the viewer is open', () => {
  const { dom, get, stored, viewer } = view();
  let restored: ReturnType<typeof view> | undefined;
  try {
    const splitter = get('historySplitter');
    const key = (name: string) => splitter.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: name, bubbles: true }));
    assert.equal(get('app').style.getPropertyValue('--sidebar-width'), '260px');

    // Arrow keys move the splitter; widths stay within the sidebar's range.
    key('ArrowRight');
    assert.equal(get('app').style.getPropertyValue('--sidebar-width'), '276px');
    assert.equal(splitter.getAttribute('aria-valuenow'), '276');
    assert.equal(stored().sidebarWidth, 276);
    for (let i = 0; i < 40; i++) key('ArrowLeft');
    assert.equal(stored().sidebarWidth, 180);
    restored = view(undefined, stored());
    assert.equal(restored.get('app').style.getPropertyValue('--sidebar-width'), '180px');

    // The viewer claims space only while the main process reports it open.
    assert.equal(get('viewerSlot').hidden, true); assert.equal(get('viewerSplitter').hidden, true);
    viewer(true);
    assert.equal(get('viewerSlot').hidden, false); assert.equal(get('viewerSplitter').hidden, false);
    viewer(false);
    assert.equal(get('viewerSlot').hidden, true); assert.equal(get('viewerSplitter').hidden, true);
  } finally { restored?.dom.window.close(); dom.window.close(); }
});

test('Selecting or creating a chat leaves settings for the conversation without showing hidden history', () => {
  const { dom, send, state, get, messages } = view();
  try {
    // Leaving settings also saves them, so look for the open request among the messages it sent.
    get('settingsButton').click();
    const before = messages.length;
    get('sessionList').querySelector<HTMLButtonElement>('button')!.click();
    assert.deepEqual({ ...messages.slice(before).find(message => message.type === 'openSession') }, { type: 'openSession', id: state.session.id });
    assert.equal(get('chat').hidden, false); assert.equal(get('composerArea').hidden, false);
    assert.equal(get('settings').hidden, true);

    // Starting a conversation from settings shows it while the sidebar stays hidden. New chat
    // waits for the settings save that leaving settings started, so acknowledge it first.
    const saved = () => send({ type: 'settingsSaved', revision: [...messages].reverse().find(message => message.type === 'saveSettings').revision });
    saved();
    get('toggleHistory').click(); get('settingsButton').click();
    get('newButton').click();
    assert.ok(messages.slice(-2).some(message => message.type === 'newChat'));
    assert.equal(get('chat').hidden, false); assert.equal(get('history').hidden, true);
    send({ ...state, session: { ...state.session, id: 'new', turns: [] } });
    assert.equal(get('chat').hidden, false); assert.equal(get('composerArea').hidden, false);
  } finally { dom.window.close(); }
});

test('History activity refreshes preserve search, scroll, and keyboard focus on the same chat', () => {
  const { dom, send, state, get, messages } = view();
  try {
    const search = get('historySearch') as HTMLInputElement;
    search.value = 'Chat'; search.dispatchEvent(new dom.window.Event('input'));
    get('historyContent').scrollTop = 120;
    get('sessionList').querySelector<HTMLButtonElement>('button')!.focus();

    // An activity snapshot rebuilds rows without moving the reader or losing their action.
    send({ type: 'chatActivity', sessions: state.sessions, anyRunning: false });
    assert.equal(get('historyContent').scrollTop, 120);
    assert.equal(search.value, 'Chat');
    assert.equal(dom.window.document.activeElement, get('sessionList').querySelector('button'));
    assert.equal(dom.window.document.activeElement!.getAttribute('aria-current'), 'true');
    get('sessionList').querySelector<HTMLButtonElement>('button')!.click();
    assert.deepEqual({ ...messages.at(-1) }, { type: 'openSession', id: state.session.id });
    assert.equal(get('history').hidden, false);

    // Keep Close chat available alongside the conversation after removing the selector.
    get('closeChat').click();
    assert.deepEqual({ ...messages.at(-1) }, { type: 'closeChat', sessionId: state.session.id });
  } finally { dom.window.close(); }
});

test('Concurrent chat navigation preserves image drafts and isolates background events and controls', () => {
  const { dom, send, state, get, messages, stored } = view();
  try {
    const prompt = get('prompt') as HTMLTextAreaElement;
    const second = { ...state.session, id: 'session2', title: 'Second chat', turns: [] };
    const sessions = [...state.sessions, { id: second.id, title: second.title, updatedAt: new Date().toISOString(), running: true, unread: true }];
    prompt.value = 'Draft one'; prompt.dispatchEvent(new dom.window.Event('input'));
    send({ type: 'draft', sessionId: 'session1', text: 'Draft one', images: [{ id: 'i', name: 'pixel', dataUrl: png }] });
    send({ ...state, sessions, anyRunning: true });
    assert.equal((get('newButton') as HTMLButtonElement).disabled, false);
    assert.equal((get('sendButton') as HTMLButtonElement).disabled, false);
    assert.equal((get('keyButton') as HTMLButtonElement).disabled, true);
    assert.equal((get('settingsForm').querySelector('input') as HTMLInputElement).disabled, true);
    assert.match(get('runningSessionList').textContent!, /Second chat · Running · Unread/);

    get('runningSessionList').querySelector<HTMLButtonElement>('button')!.click();
    assert.equal(messages.at(-1).id, second.id);
    send({ ...state, session: second, sessions, running: true, anyRunning: true });
    assert.equal(prompt.value, '');
    assert.equal(get('runningSessionList').querySelector<HTMLButtonElement>('button')!.disabled, false);
    get('stopButton').click();
    assert.deepEqual({ ...messages.at(-1) }, { type: 'stop', sessionId: second.id });

    send({ ...state, session: second, sessions, running: false, anyRunning: true });
    prompt.value = 'Draft two'; prompt.dispatchEvent(new dom.window.Event('input'));
    send({ type: 'draft', sessionId: 'session1', text: '', images: [] });
    assert.equal(prompt.value, 'Draft two');
    assert.equal(get('attachments').childElementCount, 0);
    send({ type: 'serverStatus', sessionId: 'session1', serverStatus: { wrong: 'Other chat server' }, toolCount: 99 });
    assert.doesNotMatch(get('serverStatus').textContent!, /Other chat/);
    send({ type: 'turnUpdate', sessionId: 'session1', turn: { id: 'turn1', parts: [{ kind: 'text', text: 'Wrong answer' }] } });
    assert.doesNotMatch(get('messages').textContent!, /Wrong answer/);

    // A background approval must not steal navigation or expose another chat's controls.
    send({ type: 'approvals', cards: [{ id: 'other', chatId: 'session1', kind: 'tool' }] });
    assert.equal(get('history').hidden, false);
    assert.equal(get('approvals').childElementCount, 0);
    send({ type: 'chatActivity', sessions: sessions.map(session => ({ ...session, awaitingApproval: session.id === 'session1' })), anyRunning: true });
    assert.match(get('sessionList').textContent!, /Needs approval/);
    assert.match(get('chatActivity').textContent!, /awaiting approval/);

    send({ type: 'draft', sessionId: 'session1', text: 'Restored one', images: [{ id: 'i', name: 'pixel', dataUrl: png }] });
    send({ ...state, sessions, anyRunning: true });
    assert.equal(prompt.value, 'Restored one'); assert.equal(get('attachments').childElementCount, 1);
    send({ ...state, session: second, sessions, anyRunning: true });
    assert.equal(prompt.value, 'Draft two');
    assert.equal(stored().drafts.session1.text, 'Restored one');
    assert.equal(stored().drafts.session2.text, 'Draft two');
    send({ type: 'chatDeleted', sessionId: second.id });
    send({ ...state, sessions: state.sessions });
    assert.equal(stored().drafts.session2, undefined);
  } finally { dom.window.close(); }
});

test('History separates running chats, updates activity and timers, and shows compact saved rows with deletion', () => {
  const clock = { now: 10000 }, { dom, send, state, get, advance, intervals, messages } = view(clock);
  try {
    const running = { id: 'background', title: 'Background work', updatedAt: state.sessions[0]!.updatedAt,
      running: true, activityText: '<img src=x> Thinking through options', stepStartedAt: 7000 };
    const sessions = [state.sessions[0], running];
    send({ type: 'chatActivity', sessions, anyRunning: true });

    assert.equal(get('runningChats').hidden, false);
    assert.equal(get('runningSessionList').querySelectorAll('.session-row').length, 1);
    assert.equal(get('sessionList').querySelectorAll('.session-row').length, 1);
    assert.doesNotMatch(get('history').textContent!, /Saved chats/);
    assert.equal(get('sessionList').querySelector('button')!.textContent, 'Chat');
    assert.ok(get('runningChats').compareDocumentPosition(get('sessionList')) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
    assert.equal(get('runningSessionList').querySelectorAll('button').length, 1);
    assert.equal(get('runningSessionList').querySelector('img'), null);
    assert.match(get('runningSessionList').textContent!, /Thinking through options/);
    assert.equal(get('runningSessionList').querySelector('.session-elapsed')!.textContent, '3s');
    advance(2000);
    assert.equal(get('runningSessionList').querySelector('.session-elapsed')!.textContent, '5s');

    // Activity updates replace previews and reset timing without changing the selected chat.
    send({ type: 'chatActivity', sessions: [sessions[0], { ...running, activityText: 'Tool returned results', stepStartedAt: clock.now }], anyRunning: true });
    assert.match(get('runningSessionList').textContent!, /Tool returned results/);
    assert.equal(get('runningSessionList').querySelector('.session-elapsed')!.textContent, '0s');
    assert.equal(get('sessionList').querySelector('.active')!.getAttribute('data-session-id'), state.session.id);
    get('runningSessionList').querySelector<HTMLButtonElement>('button')!.click();
    assert.deepEqual({ ...messages.at(-1) }, { type: 'openSession', id: running.id });
    assert.equal(get('history').hidden, false);
    assert.equal(get('chat').hidden, false);
    assert.equal(get('composerArea').hidden, false);

    // Search applies to both groups; finishing moves the row into saved chats.
    (get('historySearch') as HTMLInputElement).value = 'missing';
    get('historySearch').dispatchEvent(new dom.window.Event('input'));
    assert.equal(get('runningChats').hidden, true);
    (get('historySearch') as HTMLInputElement).value = '';
    send({ type: 'chatActivity', sessions: [sessions[0], { ...running, running: false }], anyRunning: false });
    assert.equal(get('runningChats').hidden, true); assert.equal(intervals.size, 0);
    const rows = get('sessionList').querySelectorAll('.session-row');
    assert.equal(rows.length, 2);
    assert.equal(rows[1]!.querySelector('button')!.textContent, running.title);
    assert.equal(rows[1]!.querySelector('.session-activity'), null);
    rows[1]!.querySelector<HTMLButtonElement>('button[aria-label="Delete Background work"]')!.click();
    assert.deepEqual({ ...messages.at(-1) }, { type: 'deleteSession', id: running.id });
  } finally { dom.window.close(); }
});

test('Switching to a running chat scrolls to the bottom and allows scrolling up during streaming', () => {
  const { dom, send, state, get } = view();
  try {
    const chat = get('chat');
    Object.defineProperties(chat, { scrollHeight: { value: 2000 }, clientHeight: { value: 400 } });
    chat.scrollTop = 0;
    const session = { ...state.session, id: 'running', title: 'Running chat' };
    const runningState = { ...state, session, running: true, anyRunning: true };
    send(runningState);
    assert.equal(chat.scrollTop, 2000);

    // Ordinary snapshots and stream updates must preserve reading older messages.
    chat.scrollTop = 100;
    send(runningState); assert.equal(chat.scrollTop, 100);
    send({ type: 'turnUpdate', sessionId: session.id, turn: { ...session.turns[0], status: 'running' }, usage: zeroUsage() });
    assert.equal(chat.scrollTop, 100);
    get('toggleHistory').click(); get('toggleHistory').click();
    assert.equal(chat.scrollTop, 100);

    // Switching chats from the pane still follows a newly selected running conversation.
    send(state); chat.scrollTop = 100;
    send(runningState);
    assert.equal(chat.scrollTop, 2000);
  } finally { dom.window.close(); }
});

test('New approvals scroll after rendering while repeated and background approvals preserve the view', () => {
  const { dom, send, state, get } = view();
  try {
    const chat = get('chat');
    Object.defineProperties(chat, {
      scrollHeight: { get: () => 2000 + get('approvals').childElementCount * 600 },
      clientHeight: { value: 400 }
    });
    const card = { id: 'first', chatId: state.session.id, kind: 'tool', serverId: '@builtin',
      toolName: 'bash', arguments: { command: 'pwd' }, scope: 'Once' };

    // New prompts reveal their decision buttons even when the user was reading earlier messages.
    chat.scrollTop = 100;
    send({ type: 'approvals', cards: [card] });
    assert.equal(chat.scrollTop, 2600);
    chat.scrollTop = 100;
    send({ type: 'approvals', cards: [card] });
    assert.equal(chat.scrollTop, 100);

    send({ type: 'approvals', cards: [card, { ...card, id: 'second' }] });
    assert.equal(chat.scrollTop, 3200);
    chat.scrollTop = 100;
    send({ type: 'approvals', cards: [] });
    assert.equal(chat.scrollTop, 100);

    // Other chats and hidden pages do not move the current viewport.
    get('settingsButton').click();
    send({ type: 'approvals', cards: [{ ...card, chatId: 'background' }] });
    assert.equal(get('settings').hidden, false);
    assert.equal(chat.scrollTop, 100);
    send({ type: 'approvals', cards: [card] });
    assert.equal(get('settings').hidden, false);
    assert.equal(chat.scrollTop, 100);

    // Returning to a chat or restoring a snapshot reveals pending controls after the chat is visible.
    get('closeSettings').click();
    assert.equal(chat.scrollTop, 2600);
    chat.scrollTop = 100;
    send({ ...state, approvalCards: [card] });
    assert.equal(chat.scrollTop, 2600);
  } finally { dom.window.close(); }
});

test('Drafts restore across page reloads and migrate the previous single draft', () => {
  for (const saved of [
    { sessionId: 'session1', draft: 'Saved draft', images: [{ id: 'i', name: 'pixel', dataUrl: png }] },
    { sessionId: 'session2', drafts: { session1: { text: 'Saved draft', images: [{ id: 'i', name: 'pixel', dataUrl: png }] } } }
  ]) {
    const { dom, get } = view(undefined, saved);
    try {
      assert.equal((get('prompt') as HTMLTextAreaElement).value, 'Saved draft');
      assert.equal(get('attachments').childElementCount, 1);
    } finally { dom.window.close(); }
  }
});

test('Chat page collapses thinking and tools, preserves disclosure during streaming, and treats user text as text', () => {
  const { dom, send, state, get } = view();
  try {
    const details = get('messages').querySelectorAll('details'); assert.equal(details.length, 2); assert.ok([...details].every(d => !d.open));
    assert.equal(dom.window.document.querySelectorAll('.user-message img').length, 1); assert.match(get('messages').textContent!, /<img src=x/);
    details[0]!.open = true;
    send({ type: 'turnUpdate', sessionId: 'session1', turn: { ...state.session.turns[0], status: 'running' }, usage: zeroUsage() });
    assert.equal(get('messages').querySelector('details')!.open, true);
    send({ ...state, settings: { ...settings, expandDetails: true } });
    assert.equal(get('messages').querySelector('details')!.open, true);
  } finally { dom.window.close(); }
});

test('Completion collapses each thinking block and tool independently and allows reopening', () => {
  for (const expandDetails of [false, true]) {
    const { dom, send, state, get } = view();
    try {
      const parts = [
        { id: 'live-thinking', kind: 'reasoning', text: 'Considering options', startedAt: 1000 },
        { id: 'live-tool', kind: 'tool', name: 'lookup', arguments: '{}', status: 'queued' }
      ];
      const turn = { ...state.session.turns[0], status: 'running', parts };
      const enabled = { ...state, running: true, settings: { ...settings, expandDetails, collapseDetailsOnComplete: true },
        session: { ...state.session, turns: [turn] } };
      const disclosures = () => [...get('messages').querySelectorAll('details')];
      const update = (parts: any[], status = 'running') => send({ type: 'turnUpdate', sessionId: 'session1', usage: zeroUsage(),
        turn: { ...turn, status, parts } });
      send(enabled);
      assert.deepEqual(disclosures().map(node => node.open), [expandDetails, expandDetails]);

      // Manual changes survive live updates, including approval waits and execution.
      disclosures().forEach(node => { node.open = true; });
      for (const status of ['awaiting_approval', 'running']) {
        update([parts[0], { ...parts[1], status }]);
        assert.deepEqual(disclosures().map(node => node.open), [true, true]);
      }

      const finishedThinking = { ...parts[0], endedAt: 2000 };
      update([finishedThinking, { ...parts[1], status: 'running' }]);
      assert.deepEqual(disclosures().map(node => node.open), [false, true]);

      // A reopened completed block stays open when another part finishes.
      disclosures()[0]!.open = true;
      const completed = [finishedThinking, { ...parts[1], status: 'done', result: 'Found it', endedAt: 3000 }];
      update(completed);
      assert.deepEqual(disclosures().map(node => node.open), [true, false]);
      disclosures()[1]!.open = true;
      update(completed, 'complete');
      assert.deepEqual(disclosures().map(node => node.open), [true, true]);
      send({ ...enabled, running: false, session: { ...enabled.session, turns: [{ ...turn, status: 'complete', parts: completed }] } });
      assert.deepEqual(disclosures().map(node => node.open), [true, true]);
    } finally { dom.window.close(); }
  }
});

test('Completion collapse handles terminal outcomes, restored chats, and the disabled setting', () => {
  for (const collapseDetailsOnComplete of [false, true]) {
    const { dom, send, state, get } = view();
    try {
      const preferences = { ...settings, expandDetails: true, collapseDetailsOnComplete };
      const outcomes = ['done', 'error', 'cancelled', 'denied', 'rejected'];
      const parts = outcomes.map((status, index) => ({ id: `tool-${index}`, kind: 'tool', name: 'lookup', arguments: '{}', status }));
      const turn = { ...state.session.turns[0], status: 'running', parts };
      send({ ...state, running: true, settings: preferences, session: { ...state.session, turns: [turn] } });
      assert.ok([...get('messages').querySelectorAll('details')].every(node => node.open === !collapseDetailsOnComplete));

      // Restored thinking without timing and interrupted tools finish with their turn.
      for (const status of ['complete', 'stopped', 'error']) {
        const liveParts = [{ id: `reasoning-${status}`, kind: 'reasoning', text: 'Thinking' },
          { id: `tool-${status}`, kind: 'tool', name: 'lookup', arguments: '{}', status: 'running' }];
        const liveTurn = { ...turn, parts: liveParts };
        send({ ...state, running: true, settings: preferences, session: { ...state.session, turns: [liveTurn] } });
        assert.ok([...get('messages').querySelectorAll('details')].every(node => node.open));
        send({ ...state, settings: preferences, session: { ...state.session, turns: [{ ...liveTurn, status }] } });
        assert.ok([...get('messages').querySelectorAll('details')].every(node => node.open === !collapseDetailsOnComplete));
      }
    } finally { dom.window.close(); }
  }
});

test('Token meters show last input separately from cumulative usage and restore after reload', () => {
  const { dom, send, state, get } = view();
  try {
    assert.equal(get('usage').textContent, 'No token usage reported yet');
    assert.equal(get('contextUsage').textContent, 'Context: —');
    const usage = { input: 2000, output: 1500, total: 3500, cached: 100, reasoning: 0 };
    const turn = { ...state.session.turns[0], usage, lastUsage: { ...usage, input: 1234 } };
    send({ type: 'turnUpdate', sessionId: 'session1', usage, turn });
    assert.equal(get('usage').textContent, 'Usage: 3.5k tokens · 100 cached');
    assert.equal(get('contextUsage').textContent, 'Context: 1.2k');
    assert.match(get('contextUsage').title, /1,234 tokens/);
    send({ ...state, session: { ...state.session, usage, turns: [turn] } });
    assert.equal(get('usage').textContent, 'Usage: 3.5k tokens · 100 cached');
    assert.equal(get('contextUsage').textContent, 'Context: 1.2k');
    assert.equal(get('contextUsage').parentElement, get('usage').parentElement);
    assert.equal(get('contextUsage').nextElementSibling, get('usage'));
    send({ ...state, settings: { ...settings, modelProfiles: [{ ...profile, maxContextTokens: 65000 }] }, session: { ...state.session, usage, turns: [turn] } });
    assert.equal(get('contextUsage').textContent, 'Context: 1.2k/65k (2%)');
    send({ ...state, session: { ...state.session, usage, turns: [turn, { ...turn, id: 'next', lastUsage: undefined, status: 'running' }] } });
    assert.equal(get('contextUsage').textContent, 'Context: 1.2k');
    send({ ...state, session: { ...state.session, turns: [] } });
    assert.equal(get('contextUsage').textContent, 'Context: —');
  } finally { dom.window.close(); }
});

test('Token meters abbreviate thousands and millions and use exact counts for percentages', () => {
  const { dom, send, state, get } = view();
  try {
    for (const [input, expected] of [[0, '0'], [999, '999'], [1000, '1k'], [24482, '24.5k'],
      [999949, '999.9k'], [999950, '1M'], [1000000, '1M'], [1234567, '1.2M']] as const) {
      const usage = { input, output: 0, total: input, cached: input, reasoning: 0 };
      send({ ...state, settings: { ...settings, modelProfiles: [{ ...profile, maxContextTokens: 1000000 }] }, session: { ...state.session, usage,
        turns: [{ ...state.session.turns[0], lastUsage: usage }] } });
      assert.equal(get('contextUsage').textContent, `Context: ${expected}/1M (${Math.round(input / 10000)}%)`);
      if (input) assert.equal(get('usage').textContent, `Usage: ${expected} tokens · ${expected} cached`);
    }
    // Old chats may have cumulative totals without a latest-request report.
    send({ ...state, session: { ...state.session, usage: { ...zeroUsage(), total: 1000 } } });
    assert.equal(get('contextUsage').textContent, 'Context: —');
    assert.equal(get('usage').textContent, 'Usage: 1k tokens · 0 cached');
  } finally { dom.window.close(); }
});

test('Chat page submits chats, handles stop, and forks selected user messages into editable drafts', () => {
  const { dom, messages, send, state, get } = view();
  try {
    (get('prompt') as HTMLTextAreaElement).value = 'Hello';
    get('composer').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    assert.equal(messages.at(-1).type, 'send'); assert.equal(messages.at(-1).text, 'Hello');
    send({ ...state, running: true }); (get('stopButton') as HTMLButtonElement).click(); assert.equal(messages.at(-1).type, 'stop');
    send({ ...state, running: false }); (dom.window.document.querySelector('.fork-button') as HTMLButtonElement).click();
    assert.equal(messages.at(-1).type, 'fork'); assert.equal(messages.at(-1).turnId, 'turn1');
    send({ type: 'draft', text: 'Edit me', images: [{ id: 'i', name: 'pixel', dataUrl: png }] });
    assert.equal((get('prompt') as HTMLTextAreaElement).value, 'Edit me'); assert.equal(get('attachments').children.length, 1);
  } finally { dom.window.close(); }
});

test('Message timestamps use saved send times, update during streaming, and support older chats', () => {
  const { dom, send, state } = view();
  try {
    const userAt = '2026-10-13T18:00:00.000Z', assistantAt = '2026-10-13T18:01:00.000Z';
    const turn = { ...state.session.turns[0], createdAt: userAt };
    send({ ...state, session: { ...state.session, turns: [turn] } });
    const userTime = () => dom.window.document.querySelector('.user-message > .message-footer time') as HTMLTimeElement;
    const assistantTime = () => dom.window.document.querySelector('.assistant-message time') as HTMLTimeElement;
    assert.equal(userTime().dateTime, userAt); assert.equal(assistantTime().dateTime, userAt);
    assert.equal(dom.window.document.querySelector('.message-head'), null);
    send({ type: 'turnUpdate', sessionId: 'session1', usage: zeroUsage(), turn: { ...turn, status: 'running', assistantCreatedAt: assistantAt } });
    assert.equal(userTime().dateTime, userAt); assert.equal(assistantTime().dateTime, assistantAt);
    assert.equal(assistantTime().textContent, new dom.window.Date(assistantAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }));
    assert.equal(assistantTime().title, new dom.window.Date(assistantAt).toLocaleString());
    send({ ...state, session: { ...state.session, turns: [{ ...turn, assistantCreatedAt: assistantAt }] } });
    assert.equal(assistantTime().dateTime, assistantAt);
    send({ ...state, session: { ...state.session, turns: [{ ...turn, createdAt: 'invalid', assistantCreatedAt: undefined }] } });
    assert.equal(userTime().textContent, ''); assert.equal(assistantTime().textContent, '');
  } finally { dom.window.close(); }
});

test('Chat page settings automatically save nullable fields and MCP configuration; invalid JSON is visible', () => {
  const { dom, messages, send, get } = view();
  try {
    (get('settingsButton') as HTMLButtonElement).click(); assert.equal(get('settings').hidden, false);
    assert.equal(get('appVersion').textContent, 'Aigent Desktop version 1.2.3-test');
    assert.deepEqual(JSON.parse((get('mcpServers') as HTMLTextAreaElement).value), { mcpServers: {} });
    const field = dom.window.document.querySelector('[name="temperature"]') as HTMLInputElement; field.value = '';
    const contextField = dom.window.document.querySelector('[name="maxContextTokens"]') as HTMLInputElement;
    assert.equal(contextField.value, ''); contextField.value = '65000';
    const limitField = dom.window.document.querySelector('[name="maxToolResultChars"]') as HTMLInputElement;
    assert.equal(limitField.value, '20000'); limitField.value = '1234';
    (get('mcpServers') as HTMLTextAreaElement).value = '{"mcpServers":{"time":{"command":"uvx","args":["mcp-server-time"]}}}';
    get('mcpServers').dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.equal(messages.at(-1).type, 'saveSettings'); assert.equal(messages.at(-1).settings.modelProfiles[0].temperature, null); assert.equal(messages.at(-1).settings.mcpServers.time.command, 'uvx');
    assert.equal(messages.at(-1).settings.maxToolResultChars, 1234);
    assert.equal(messages.at(-1).settings.modelProfiles[0].maxContextTokens, 65000);
    assert.equal(messages.at(-1).settings.collapseDetailsOnComplete, false);
    send({ type: 'settingsSaved', revision: messages.at(-1).revision });

    const collapseField = dom.window.document.querySelector<HTMLInputElement>('[name="collapseDetailsOnComplete"]')!;
    collapseField.checked = true;
    collapseField.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.equal(messages.at(-1).settings.collapseDetailsOnComplete, true);
    send({ type: 'settingsSaved', revision: messages.at(-1).revision });

    const otherWorkspacesField = dom.window.document.querySelector<HTMLInputElement>('[name="showOtherWorkspaceChats"]')!;
    assert.equal(otherWorkspacesField.checked, false);
    otherWorkspacesField.checked = true;
    otherWorkspacesField.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.equal(messages.at(-1).settings.showOtherWorkspaceChats, true);
    send({ type: 'settingsSaved', revision: messages.at(-1).revision });

    const themeField = dom.window.document.querySelector<HTMLSelectElement>('[name="theme"]')!;
    assert.equal(themeField.value, 'system');
    themeField.value = 'dark';
    themeField.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.equal(messages.at(-1).settings.theme, 'dark');
    send({ type: 'settingsSaved', revision: messages.at(-1).revision });

    contextField.value = '';
    limitField.value = '0';
    limitField.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.equal(messages.at(-1).settings.maxToolResultChars, 0);
    assert.equal(messages.at(-1).settings.modelProfiles[0].maxContextTokens, null);
    send({ type: 'settingsSaved', revision: messages.at(-1).revision });
    (get('mcpServers') as HTMLTextAreaElement).value = 'invalid';
    get('mcpServers').dispatchEvent(new dom.window.Event('input', { bubbles: true })); assert.equal(get('settingsError').hidden, false);
    const count = messages.length;
    for (const invalid of ['null', '[]', '{"mcpServers":[]}', '{"time":{"command":"uvx"}}']) {
      (get('mcpServers') as HTMLTextAreaElement).value = invalid;
      get('mcpServers').dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      assert.equal(get('settingsError').hidden, false); assert.equal(messages.length, count);
    }
  } finally { dom.window.close(); }
});

test('Settings save immediately, keep newer edits during acknowledgements, and save again on close', () => {
  const { dom, messages, send, state, get } = view();
  try {
    get('settingsButton').click();
    assert.equal(dom.window.document.getElementById('saveSettingsButton'), null);
    const model = dom.window.document.querySelector<HTMLInputElement>('[name="model"]')!;
    const edit = (value: string) => { model.value = value; model.dispatchEvent(new dom.window.Event('input', { bubbles: true })); };
    const saves = () => messages.filter(message => message.type === 'saveSettings');
    edit('first'); assert.equal(saves().length, 1); assert.equal(saves()[0].settings.modelProfiles[0].model, 'first');
    edit('second'); edit('latest'); assert.equal(saves().length, 1);
    send({ ...state, settings: { ...settings, modelProfiles: [{ ...profile, model: 'first' }] } });
    send({ type: 'settingsSaved', revision: saves()[0].revision });
    assert.equal(get('settings').hidden, false); assert.equal(model.value, 'latest');
    assert.equal(saves().length, 2); assert.equal(saves()[1].settings.modelProfiles[0].model, 'latest');
    get('closeSettings').click(); assert.equal(get('settings').hidden, true);
    // The redundant save waits for the in-flight write and retains the latest values.
    send({ ...state, settings: { ...settings, modelProfiles: [{ ...profile, model: 'latest' }] } });
    send({ type: 'settingsSaved', revision: saves()[1].revision });
    assert.equal(saves().length, 3); assert.equal(saves()[2].settings.modelProfiles[0].model, 'latest');
    send({ type: 'settingsSaved', revision: saves()[2].revision });
    assert.equal(get('settings').hidden, true); assert.equal(get('notice').hidden, true);
    get('settingsButton').click();
    assert.equal(get('settings').hidden, false);
    get('settingsButton').click();
    assert.equal(get('settings').hidden, true); assert.equal(saves().length, 4);
    send({ type: 'settingsSaved', revision: saves()[3].revision });
    get('settingsButton').click();
    get('newButton').click(); assert.equal(saves().length, 5);
    assert.equal(saves()[4].settings.modelProfiles[0].model, 'latest');
  } finally { dom.window.close(); }
});

for (const outcome of ['settingsSaved', 'settingsSaveFailed']) {
  test(`History becomes selectable after leaving settings and receiving ${outcome}`, () => {
    const { dom, messages, send, state, get } = view();
    try {
      get('settingsButton').click();
      get('closeSettings').click();
      const save = messages.at(-1);
      assert.equal(save.type, 'saveSettings');
      assert.equal(get('history').hidden, false);

      // Host snapshots can arrive before the save acknowledgement, while navigation is still blocked.
      send(state);
      const buttons = [...get('sessionList').querySelectorAll<HTMLButtonElement>('.session-row button')];
      assert.equal(buttons.length, 2);
      assert.ok(buttons.every(button => button.disabled));

      // Completing the save must restore the existing rows without reopening history.
      send({ type: outcome, revision: save.revision, text: 'Disk unavailable' });
      assert.equal(get('history').hidden, false);
      assert.ok(buttons.every(button => !button.disabled));
      buttons[1]!.click();
      assert.deepEqual({ ...messages.at(-1) }, { type: 'deleteSession', id: state.session.id });
      buttons[0]!.click();
      assert.deepEqual({ ...messages.at(-1) }, { type: 'openSession', id: state.session.id });
      assert.equal(get('chat').hidden, false);
    } finally { dom.window.close(); }
  });
}

for (const failure of ['json', 'validation', 'save']) {
  test(`A successful settings update clears an older ${failure} error banner`, () => {
    const { dom, messages, send, get } = view();
    try {
      get('settingsButton').click();
      const permission = get('permission') as HTMLTextAreaElement;
      const model = dom.window.document.querySelector<HTMLInputElement>('[name="model"]')!;

      // Leaving invalid settings promotes the current error into the shared banner.
      if (failure === 'json') permission.value = '{';
      if (failure === 'validation') model.value = '';
      get('closeSettings').click();
      if (failure === 'save') {
        send({ type: 'settingsSaveFailed', revision: messages.at(-1).revision, text: 'Disk unavailable' });
      }
      assert.equal(get('notice').hidden, false);
      assert.equal(get('settingsError').hidden, false);

      // A valid edit keeps the banner until the host confirms the settings were saved.
      get('settingsButton').click();
      permission.value = '"ask"'; model.value = 'corrected';
      model.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      const corrected = messages.at(-1);
      assert.equal(corrected.type, 'saveSettings');
      assert.equal(get('notice').hidden, false);
      send({ type: 'settingsSaved', revision: corrected.revision });
      assert.equal(get('notice').hidden, true);
      assert.equal(get('settingsError').hidden, true);
    } finally { dom.window.close(); }
  });
}

test('An older successful save preserves newer settings errors', () => {
  const { dom, messages, send, get } = view();
  try {
    get('settingsButton').click();
    const permission = get('permission') as HTMLTextAreaElement;
    permission.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    const earlier = messages.at(-1);

    // A later invalid edit must survive acknowledgement of the earlier valid edit.
    permission.value = '{';
    get('closeSettings').click();
    const error = get('noticeText').textContent;
    send({ type: 'settingsSaved', revision: earlier.revision });
    assert.equal(get('notice').hidden, false);
    assert.equal(get('noticeText').textContent, error);
    assert.equal(get('settingsError').hidden, false);
  } finally { dom.window.close(); }
});

test('A successful settings update preserves unrelated notices that replace a settings error', () => {
  const { dom, messages, send, get } = view();
  try {
    get('settingsButton').click();
    const permission = get('permission') as HTMLTextAreaElement;
    permission.value = '{';
    get('closeSettings').click();
    assert.equal(get('notice').hidden, false);

    // A chat error can replace the settings banner while the corrected save is pending.
    get('settingsButton').click();
    permission.value = '"ask"';
    permission.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    const corrected = messages.at(-1);
    send({ type: 'notice', text: 'Request failed', error: true });
    send({ type: 'settingsSaved', revision: corrected.revision });
    assert.equal(get('notice').hidden, false);
    assert.equal(get('noticeText').textContent, 'Request failed');
  } finally { dom.window.close(); }
});

test('Settings handle validation and failed saves without losing edits or blocking subsequent saves', () => {
  const { dom, messages, send, state, get } = view();
  try {
    get('settingsButton').click();
    const model = dom.window.document.querySelector<HTMLInputElement>('[name="model"]')!;
    model.value = 'first'; model.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    const first = messages.at(-1);
    model.value = ''; model.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.equal(get('settingsError').hidden, false); assert.equal(messages.at(-1), first);
    send({ type: 'settingsSaved', revision: first.revision });
    send(state); assert.equal(model.value, ''); assert.equal(get('settingsError').hidden, false);
    get('closeSettings').click(); assert.match(get('noticeText').textContent!, /Settings not saved/);
    get('settingsButton').click(); assert.equal(model.value, '');
    model.value = 'retry'; model.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    const failed = messages.at(-1);
    send({ type: 'settingsSaveFailed', revision: failed.revision, text: 'Disk unavailable' });
    assert.equal(get('settings').hidden, false); assert.match(get('settingsError').textContent!, /Disk unavailable/);
    get('closeSettings').click();
    assert.equal(messages.at(-1).type, 'saveSettings'); assert.equal(messages.at(-1).settings.modelProfiles[0].model, 'retry');
    assert.notEqual(messages.at(-1).revision, failed.revision);
    send({ type: 'settingsSaveFailed', revision: messages.at(-1).revision, text: 'Disk unavailable' });
    assert.match(get('noticeText').textContent!, /Disk unavailable/);
    get('settingsButton').click(); assert.equal(model.value, 'retry');
    send({ ...state, running: true });
    assert.equal(model.disabled, true); assert.equal((get('reviewerKeyButton') as HTMLButtonElement).disabled, true);
    const count = messages.length;
    get('closeSettings').click(); assert.equal(messages.length, count);
  } finally { dom.window.close(); }
});

test('Raw reasoning is labeled Thinking; actual summaries are labeled Thinking summary', () => {
  const { dom, send, state } = view();
  try {
    for (const source of ['raw', 'summary']) {
      send({ type: 'turnUpdate', sessionId: 'session1', usage: zeroUsage(), turn: { ...state.session.turns[0],
        parts: [{ id: 'r', kind: 'reasoning', reasoningSource: source, text: 'Visible reasoning' }] } });
      const details = dom.window.document.querySelector<HTMLDetailsElement>('#messages details')!;
      assert.equal(details.querySelector('summary')!.textContent, source === 'raw' ? 'Thinking' : 'Thinking summary');
      assert.equal(details.open, false); assert.match(details.textContent!, /Visible reasoning/);
    }
  } finally { dom.window.close(); }
});

test('Thinking and tool timers count while streaming, freeze on completion, and survive restored state', () => {
  const clock = { now: 1000 }, { dom, send, state, advance, intervals } = view(clock);
  try {
    const parts = [
      { id: 'r', kind: 'reasoning', reasoningSource: 'raw', text: 'Consider the options.', startedAt: 1000 },
      { id: 't', kind: 'tool', name: 'lookup', arguments: '{}', status: 'running', startedAt: 1000 }
    ];
    const update = (status: string, parts: any[]) => send({ type: 'turnUpdate', sessionId: 'session1', usage: zeroUsage(),
      turn: { ...state.session.turns[0], status, parts } });
    update('running', parts);
    const label = () => dom.window.document.querySelector('.reasoning summary')!.textContent;
    const tool = () => dom.window.document.querySelector('.tool-status')!.textContent;
    assert.equal(label(), 'Thinking for 0s'); assert.equal(tool(), '0s'); assert.equal(intervals.size, 1);
    const details = dom.window.document.querySelector('details.reasoning') as HTMLDetailsElement;
    details.open = true;
    assert.equal(details.querySelectorAll('.detail-chevron').length, 1);
    advance(6000);
    assert.equal(label(), 'Thinking for 6s'); assert.equal(tool(), '6s'); assert.equal(details.open, true);
    // Thinking finishes while the rest of the turn continues; its timer must stop independently.
    const finishedReasoning = [{ ...parts[0], endedAt: 7000 }, parts[1]];
    update('running', finishedReasoning); advance(3000);
    assert.equal(label(), 'Thinking for 6s'); assert.equal(tool(), '9s');
    const completed = [finishedReasoning[0], { ...parts[1], status: 'done', endedAt: 10000 }];
    update('complete', completed); assert.equal(tool(), 'done in 9s'); assert.equal(intervals.size, 0);
    advance(20000); assert.equal(label(), 'Thinking for 6s'); assert.equal(tool(), 'done in 9s');
    send({ ...state, session: { ...state.session, turns: [{ ...state.session.turns[0], status: 'complete', parts: completed }] } });
    assert.equal(label(), 'Thinking for 6s'); assert.equal(tool(), 'done in 9s');
    // A restored live turn starts a timer even when its DOM is built before being attached.
    send({ ...state, running: true, session: { ...state.session, turns: [{ ...state.session.turns[0], status: 'running', parts }] } });
    assert.equal(intervals.size, 1); advance(1000); assert.equal(tool(), '30s');
    send({ ...state, session: { ...state.session, id: 'other', turns: [] } }); assert.equal(intervals.size, 0);
  } finally { dom.window.close(); }
});

test('Assistant Markdown renders headings, emphasis, lists, quotes, code, and scrollable aligned tables', () => {
  const { dom, send, state } = view();
  try {
    const text = '# Heading\n\n**Bold** and *italic* and ~~gone~~ with `inline()`.\n\n- One\n- Two\n\n1. First\n2. Second\n\n> Quoted text\n\n```ts\nconst value = "<safe>";\n```\n\n| Name | Count |\n| :--- | ---: |\n| Item | 42 |';
    send({ type: 'turnUpdate', sessionId: 'session1', usage: zeroUsage(), turn: { ...state.session.turns[0], parts: [{ id: 'answer', kind: 'text', text }] } });
    const rendered = dom.window.document.querySelector('.assistant-parts .markdown')!;
    assert.equal(rendered.querySelector('h1')!.textContent, 'Heading'); assert.equal(rendered.querySelector('strong')!.textContent, 'Bold');
    assert.equal(rendered.querySelector('em')!.textContent, 'italic'); assert.equal(rendered.querySelector('s')!.textContent, 'gone');
    assert.equal(rendered.querySelectorAll('ul li').length, 2); assert.equal(rendered.querySelectorAll('ol li').length, 2);
    assert.equal(rendered.querySelector('blockquote p')!.textContent, 'Quoted text');
    assert.equal(rendered.querySelector('pre code')!.textContent, 'const value = "<safe>";\n');
    assert.equal(rendered.querySelector('pre code')!.className, 'language-ts');
    assert.equal(rendered.querySelector('.markdown-table')!.getAttribute('tabindex'), '0');
    assert.equal(rendered.querySelector('th.align-right')!.textContent, 'Count'); assert.equal(rendered.querySelector('[style]'), null);
    assert.match(dom.window.document.querySelector('.user-message .message-text')!.textContent!, /<img src=x/);
  } finally { dom.window.close(); }
});

test('Markdown updates an unfinished streamed code fence and formats restored responses', () => {
  const { dom, send, state } = view();
  try {
    const update = (text: string) => send({ type: 'turnUpdate', sessionId: 'session1', usage: zeroUsage(), turn: { ...state.session.turns[0], status: 'running', parts: [{ id: 'answer', kind: 'text', text }] } });
    update('```js\nconst x ='); assert.equal(dom.window.document.querySelector('.markdown pre code')!.textContent, 'const x =');
    update('```js\nconst x = 1;\n```\n\n**Done**'); assert.equal(dom.window.document.querySelector('.markdown strong')!.textContent, 'Done');
    const text = '## Saved reply\n\nA [link](https://example.com).';
    send({ ...state, session: { ...state.session, turns: [{ ...state.session.turns[0], parts: [{ id: 'answer', kind: 'text', text }] }] } });
    assert.equal(dom.window.document.querySelector('.markdown h2')!.textContent, 'Saved reply');
  } finally { dom.window.close(); }
});

test('Markdown escapes raw HTML, rejects executable links, and does not fetch embedded remote images', () => {
  const { dom, send, state } = view();
  try {
    const text = '<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n[Bad](javascript:alert(1)) [Command](command:workbench.action.files.openFile) [File](file:///private)\n\n![Remote](https://example.com/pixel.png)\n\n```html\n<img src=x onerror=alert(1)>\n```';
    send({ type: 'turnUpdate', sessionId: 'session1', usage: zeroUsage(), turn: { ...state.session.turns[0], parts: [{ id: 'answer', kind: 'text', text }] } });
    const rendered = dom.window.document.querySelector('.markdown')!;
    assert.equal(rendered.querySelector('script, img, iframe, svg, [onerror]'), null);
    assert.match(rendered.textContent!, /<script>alert\(1\)<\/script>/);
    const anchors = [...rendered.querySelectorAll('a')]; assert.equal(anchors.length, 1); assert.equal(anchors[0]!.href, 'https://example.com/pixel.png');
  } finally { dom.window.close(); }
});

test('Clicking a formatted web or email link asks the main process to open it and prevents page navigation', () => {
  const { dom, messages, send, state } = view();
  try {
    send({ type: 'turnUpdate', sessionId: 'session1', usage: zeroUsage(), turn: { ...state.session.turns[0], parts: [{ id: 'answer', kind: 'text', text: '[**Website**](https://example.com/docs) [Email](mailto:hello@example.com)' }] } });
    const strong = dom.window.document.querySelector('.markdown a strong')!;
    const click = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }); strong.dispatchEvent(click);
    assert.equal(click.defaultPrevented, true); assert.equal(messages.at(-1).type, 'openLink'); assert.equal(messages.at(-1).url, 'https://example.com/docs');
    const email = dom.window.document.querySelectorAll('.markdown a')[1]!;
    email.dispatchEvent(new dom.window.MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }));
    assert.equal(messages.at(-1).url, 'mailto:hello@example.com');
  } finally { dom.window.close(); }
});

test('File links work in Markdown, plain user messages, and tool responses without interpreting tool HTML', () => {
  const { dom, messages, send, state } = view();
  try {
    const text = 'See src/agent.ts:30:5, `package.json`, @Dockerfile, and [a **file**](</work/a%20file.ts:7>).\n\n' +
      '[`src/inside.ts`](https://example.com) https://example.com/src/url.ts:8 user@example.com\n\n```ts\nsrc/code.ts:5\n```';
    const result = 'Edited [a file.ts:7](</work/a%20file.ts:7>). <img src=x onerror=alert(1)>\n"src/search.ts":12:needle';
    send({ ...state, session: { ...state.session, turns: [{ ...state.session.turns[0], text: 'Check src/user.ts:2 and @Dockerfile. <b>literal</b>', parts: [
      { id: 'answer', kind: 'text', text },
      { id: 'tool', kind: 'tool', name: 'edit', arguments: '{}', result, status: 'done' }
    ] }] } });
    const markdown = dom.window.document.querySelector('.markdown')!;
    const files = [...markdown.querySelectorAll<HTMLAnchorElement>('a.file-link')];
    assert.deepEqual(files.map(link => link.dataset.filePath), ['src/agent.ts', 'package.json', 'Dockerfile', '/work/a file.ts']);
    assert.equal(markdown.querySelector('pre a'), null); assert.equal(markdown.querySelector('a a'), null);
    files[0]!.click(); assert.deepEqual({ ...messages.at(-1) }, { type: 'openFile', path: 'src/agent.ts', line: 30, column: 5 });
    files[1]!.click(); assert.deepEqual({ ...messages.at(-1) }, { type: 'openFile', path: 'package.json' });
    files[3]!.querySelector('strong')!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    assert.deepEqual({ ...messages.at(-1) }, { type: 'openFile', path: '/work/a file.ts', line: 7 });
    const tool = dom.window.document.querySelector('.detail-body pre:last-child')!;
    assert.equal(tool.textContent, 'Edited a file.ts:7. <img src=x onerror=alert(1)>\n"src/search.ts":12:needle'); assert.equal(tool.querySelector('img'), null);
    tool.querySelector<HTMLAnchorElement>('a.file-link')!.click();
    assert.deepEqual({ ...messages.at(-1) }, { type: 'openFile', path: '/work/a file.ts', line: 7 });
    const user = dom.window.document.querySelector('.user-message .message-text')!;
    assert.equal(user.querySelector('b'), null); assert.equal(user.querySelectorAll('a.file-link').length, 2);
    user.querySelector<HTMLAnchorElement>('a')!.dispatchEvent(new dom.window.MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }));
    assert.deepEqual({ ...messages.at(-1) }, { type: 'openFile', path: 'src/user.ts', line: 2 });
  } finally { dom.window.close(); }
});

test('Streamed and restored file references keep their line numbers and ignore invalid locations', () => {
  const { dom, send, state } = view();
  try {
    const update = (text: string) => send({ type: 'turnUpdate', sessionId: 'session1', usage: zeroUsage(), turn: { ...state.session.turns[0], status: 'running', parts: [{ id: 'answer', kind: 'text', text }] } });
    update('`src/agent.ts:3'); update('`src/agent.ts:30`');
    assert.equal(dom.window.document.querySelector<HTMLAnchorElement>('.markdown a')!.dataset.fileLine, '30');
    const text = '`src/agent.ts:30` src/no.ts:0 [Bad](command:run) [Bad](file:///private)';
    send({ ...state, session: { ...state.session, turns: [{ ...state.session.turns[0], parts: [{ id: 'answer', kind: 'text', text }] }] } });
    assert.equal(dom.window.document.querySelectorAll('.markdown a').length, 1);
    assert.equal(dom.window.document.querySelector<HTMLAnchorElement>('.markdown a')!.dataset.fileLine, '30');
  } finally { dom.window.close(); }
});

test('MCP-style links preserve escaped labels and encoded filenames in both Markdown and tool text', () => {
  const { dom, messages, send, state } = view();
  try {
    const link = '[src/a file \\[x\\]#.ts:7](</work/src/a%20file%20%5Bx%5D%23.ts:7>)';
    send({ ...state, session: { ...state.session, turns: [{ ...state.session.turns[0], parts: [
      { id: 'answer', kind: 'text', text: link },
      { id: 'tool', kind: 'tool', name: 'edit', arguments: '{}', result: link, status: 'done' }
    ] }] } });
    const anchors = [...dom.window.document.querySelectorAll<HTMLAnchorElement>('a.file-link')];
    assert.equal(anchors.length, 2);
    for (const anchor of anchors) {
      anchor.click(); assert.deepEqual({ ...messages.at(-1) }, { type: 'openFile', path: '/work/src/a file [x]#.ts', line: 7 });
    }
    assert.equal(dom.window.document.querySelector('.markdown a')!.textContent, 'src/a file [x]#.ts:7');
    assert.equal(dom.window.document.querySelector('.detail-body a')!.textContent, 'src/a file [x]#.ts:7');
  } finally { dom.window.close(); }
});

test('Live activity replaces the generic indicator with waiting time and estimated streamed tokens', () => {
  const clock = { now: 10000 }, { dom, send, state, advance } = view(clock);
  try {
    const indicator = () => dom.window.document.querySelector('.thinking')!.textContent;
    const update = (activity?: any) => send({ type: 'turnUpdate', sessionId: 'session1', usage: zeroUsage(),
      turn: { ...state.session.turns[0], status: 'running', parts: [], activity } });

    // Waiting stages count elapsed time between host updates.
    update({ kind: 'model', startedAt: 10000, outputChars: 0, toolChars: 0 });
    assert.equal(indicator(), 'Waiting for response for 0s');
    advance(4000); assert.equal(indicator(), 'Waiting for response for 4s');

    // Streaming stages estimate tokens from characters and name the tool being written or reviewed.
    update({ kind: 'model', startedAt: 10000, respondingAt: 14000, outputChars: 40, toolChars: 0 });
    assert.equal(indicator(), 'Model responding · ~10 tokens · 4s');
    update({ kind: 'model', startedAt: 10000, respondingAt: 14000, outputChars: 4400, toolKey: '0', toolName: 'edit', toolChars: 4000 });
    assert.equal(indicator(), 'Writing edit call · ~1k tokens · 4s');
    update({ kind: 'review', startedAt: 14000, toolName: 'edit', outputChars: 0 });
    advance(2000); assert.equal(indicator(), 'Waiting for reviewer of edit for 2s');
    update({ kind: 'review', startedAt: 14000, respondingAt: 16000, toolName: 'edit', outputChars: 8 });
    assert.equal(indicator(), 'Reviewer assessing edit · ~2 tokens · 2s');

    // Without activity the generic indicator remains.
    update(undefined); assert.equal(indicator(), 'Waiting for model');
  } finally { dom.window.close(); }
});
