import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Ajv from 'ajv';
import { profile, settings } from './helpers';
import { defaultProfile } from '../src/profiles';
import type { ModelProfile } from '../src/types';
import { SettingsService, validateSettings } from '../src/settings';
import { JsonSettingsStore } from '../src/settings-store';
import { parseJsonc } from '../src/json-files';
import type { ConfigurationChange } from '../src/host';

const schema = JSON.parse(readFileSync('settings-schema.json', 'utf8')).properties;

/** Writes `aigent.*` user and workspace files in a temporary folder and opens a real store and service on them. */
async function fixture(t: TestContext, user: Record<string, unknown> = {}, workspace?: Record<string, unknown>) {
  const directory = await mkdtemp(join(tmpdir(), 'aigent-settings-'));
  const userPath = join(directory, 'user', 'settings.json');
  const workspaceFolder = join(directory, 'workspace');
  const workspacePath = join(workspaceFolder, '.aigent', 'settings.json');
  await mkdir(workspaceFolder, { recursive: true });

  // Prefix short keys so tests read like the settings form.
  const prefixed = (values: Record<string, unknown>) => Object.fromEntries(Object.entries(values).map(([key, value]) => [`aigent.${key}`, value]));
  const write = async (path: string, values: Record<string, unknown>) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(prefixed(values)));
  };
  await write(userPath, user);
  if (workspace) await write(workspacePath, workspace);

  const store = new JsonSettingsStore(userPath, workspacePath, schema);
  const service = new SettingsService(store, { workspaceFolder, bashSupported: false });
  const read = async (path: string) => {
    const values = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(values).map(([key, value]) => [key.replace(/^aigent\./, ''), value]));
  };
  t.after(async () => { store.dispose(); await rm(directory, { recursive: true, force: true }); });
  return { directory, userPath, workspacePath, workspaceFolder, store, service,
    setUser: (values: Record<string, unknown>) => write(userPath, values),
    setWorkspace: (values: Record<string, unknown>) => write(workspacePath, values),
    readUser: () => read(userPath), readWorkspace: () => read(workspacePath) };
}

test('Workspace values override user values, which override schema defaults', async t => {
  const f = await fixture(t, { systemPrompt: 'user prompt', maxIterations: 7 }, { maxIterations: 9 });
  assert.equal(f.store.get('maxIterations', 0), 9);
  assert.equal(f.store.get('systemPrompt', ''), 'user prompt');
  assert.equal(f.store.get('requestTimeoutSeconds', 0), 180);
  assert.deepEqual(f.store.inspect('maxIterations'), { defaultValue: 25, globalValue: 7, workspaceValue: 9 });

  // Returned values are copies; callers cannot change the stored settings by mutating them.
  const servers = f.store.get<Record<string, unknown>>('mcpServers', {});
  servers.injected = {};
  assert.deepEqual(f.store.get('mcpServers', {}), {});
});

test('Model profiles and the reviewer fallback use only the user catalog and save to user settings', async t => {
  const first = profile, second = { ...first, id: 'second', model: 'second-model', endpointUrl: 'https://second.test/v1', apiMode: 'chatCompletions' as const };
  const f = await fixture(t, { modelProfiles: [first, second], defaultProfileId: 'second' },
    { modelProfiles: [{ ...first, endpointUrl: 'https://project.test/v1' }], defaultProfileId: 'default' });
  assert.deepEqual(f.service.read().modelProfiles, [first, second]);
  assert.equal(f.service.read().defaultProfileId, 'second');
  assert.deepEqual(f.service.readReviewer(), { model: 'second-model', endpointUrl: 'https://second.test/v1', apiMode: 'chatCompletions', timeoutSeconds: 30 });
  assert.equal(f.service.hasProfiles(), true);

  // Saving writes the user catalog; the workspace copy is left alone and keeps no authority.
  await f.service.save(f.service.read());
  assert.deepEqual((await f.readUser()).modelProfiles, [first, second]);
  assert.equal((await f.readWorkspace()).defaultProfileId, 'default');
  for (const invalid of [null, {}, '', 'invalid']) assert.throws(() => validateSettings({ ...settings, modelProfiles: invalid }));
  assert.throws(() => validateSettings({ ...settings, modelProfiles: [first], defaultProfileId: 'missing' }), /default/);
});

test('First-run setup is needed until user settings define a profile', async t => {
  const f = await fixture(t, {}, { modelProfiles: [profile] });
  assert.equal(f.service.hasProfiles(), false);
  assert.equal(f.service.read().modelProfiles.length, 1);
  await f.setUser({ modelProfiles: [profile] });
  f.store.reloadAll();
  assert.equal(f.service.hasProfiles(), true);
});

test('Settings preserve scope authority, save permissions to user settings, and ignore project always mode', async t => {
  const f = await fixture(t, { permission: { 'files/*': 'allow' }, permissionMode: 'normal' },
    { permission: { 'files/write': 'ask', 'files/delete': 'deny' }, permissionMode: 'always', systemPrompt: 'project prompt' });
  assert.deepEqual(f.service.read().permission, { 'files/*': 'allow' });
  assert.equal(f.service.read().permissionMode, 'normal');

  // The workspace policy restricts the user policy and appears as its own layer.
  let state = f.service.readAuthorizationState();
  assert.equal(state.engine.evaluate('files', 'read', {}).action, 'allow');
  assert.equal(state.engine.evaluate('files', 'write', {}).action, 'ask');
  assert.equal(state.engine.evaluate('files', 'delete', {}).action, 'deny');
  assert.deepEqual(state.engine.evaluate('files', 'write', {}).trace.map(entry => entry.source), ['User', 'Workspace']);
  assert.equal(state.workspace, f.service.workspaceContext());
  assert.match(state.workspace, /^file:\/\//);

  // User-only keys save to user settings; a key the workspace already overrides saves to the workspace.
  await f.service.save({ ...validateSettings({ ...settings, systemPrompt: 'saved prompt' }), permission: 'ask' });
  assert.equal((await f.readUser()).permission, 'ask');
  assert.equal((await f.readUser()).permissionMode, 'normal');
  assert.equal((await f.readWorkspace()).systemPrompt, 'saved prompt');
  assert.equal((await f.readUser()).systemPrompt, undefined);
  assert.deepEqual((await f.readWorkspace()).permission, { 'files/write': 'ask', 'files/delete': 'deny' });

  // An invalid workspace policy disables tools while ordinary chat settings stay readable.
  await f.setWorkspace({ permission: { '*': { rules: [] } } });
  f.store.reloadAll();
  state = f.service.readAuthorizationState();
  assert.match(state.diagnostics!, /Workspace/);
  assert.equal(state.engine.evaluate('files', 'read', {}).action, 'deny');
  assert.doesNotThrow(() => validateSettings(f.service.read(), false));

  // An invalid user policy is reported, and a missing one means ask.
  await f.setWorkspace({});
  await f.setUser({ permission: null });
  f.store.reloadAll();
  assert.match(f.service.readAuthorizationState().diagnostics!, /User/);
  assert.throws(() => validateSettings({ ...settings, permission: null }), /aigent.permission/);
  await f.setUser({});
  f.store.reloadAll();
  assert.equal(f.service.read().permission, 'ask');
  assert.equal(f.service.read().permissionMode, 'normal');
});

test('A workspace file that cannot be parsed keeps its last values and disables tools until fixed', async t => {
  const f = await fixture(t, { permission: 'allow' }, { permission: 'deny' });
  await writeFile(f.workspacePath, '{ "aigent.permission": ');
  f.store.reloadAll();
  assert.equal(f.store.inspect('permission')!.workspaceValue, 'deny');
  assert.equal(f.store.problems().length, 1);
  assert.match(f.service.readAuthorizationState().diagnostics!, /settings\.json/);

  // Comments and trailing commas are accepted (JSONC).
  await writeFile(f.workspacePath, '{\n  // Project restriction\n  "aigent.permission": "ask", /* trailing */\n}');
  f.store.reloadAll();
  assert.deepEqual(f.store.problems(), []);
  assert.equal(f.service.readAuthorizationState().diagnostics, undefined);
  assert.equal(f.store.inspect('permission')!.workspaceValue, 'ask');
});

test('JSONC parsing keeps comment-like text inside strings', () => {
  assert.deepEqual(parseJsonc('{"url": "https://example.test/v1", "glob": "/* not a comment */", "list": [1, 2,],}'),
    { url: 'https://example.test/v1', glob: '/* not a comment */', list: [1, 2] });
  assert.deepEqual(parseJsonc('  '), {});
  assert.throws(() => parseJsonc('{"a": }'));
});

test('Remembering a mode updates only the user default', async t => {
  const f = await fixture(t, {}, { permissionMode: 'always' });
  for (const mode of ['auto', 'normal'] as const) {
    await f.service.savePermissionMode(mode);
    assert.equal((await f.readUser()).permissionMode, mode);
  }
  assert.equal((await f.readWorkspace()).permissionMode, 'always');
  assert.equal(f.service.read().permissionMode, 'normal');
});

test('Writes keep unrelated keys, reject unknown settings, and notify listeners of external edits', async t => {
  const f = await fixture(t, { systemPrompt: 'user prompt' });
  await writeFile(f.userPath, JSON.stringify({ 'aigent.systemPrompt': 'user prompt', 'other.setting': 1 }));
  f.store.reloadAll();
  await f.store.update('maxIterations', 3, 'user');
  assert.deepEqual(JSON.parse(await readFile(f.userPath, 'utf8')), { 'aigent.systemPrompt': 'user prompt', 'other.setting': 1, 'aigent.maxIterations': 3 });
  await f.store.update('maxIterations', undefined, 'user');
  assert.equal(f.store.inspect('maxIterations')!.globalValue, undefined);
  await assert.rejects(f.store.update('unknownSetting', 1, 'user'), /Unknown setting/);

  // Listeners learn which keys changed, including enclosing sections, after an external edit.
  const changes: ConfigurationChange[] = [];
  const subscription = f.store.onDidChange(change => changes.push(change));
  await f.setWorkspace({ 'bash.enabled': false });
  f.store.reloadAll();
  assert.equal(changes.length, 1);
  assert.ok(changes[0]!.affects('bash.enabled') && changes[0]!.affects('bash'));
  assert.ok(!changes[0]!.affects('systemPrompt'));
  subscription.dispose();
});

test('Permission schema declares both supported types and retains scalar and granular validation', () => {
  const permission = schema['aigent.permission'];
  assert.deepEqual(permission.type, ['string', 'object']);
  assert.equal(permission.default, 'ask');

  const validate = new Ajv({ strict: false }).compile(permission);
  for (const value of ['allow', 'ask', 'deny', { '*': 'ask', 'files/read': {
    default: 'ask', rules: [{ arguments: { '/path': { glob: 'docs/*' } }, action: 'allow' }]
  } }]) assert.equal(validate(value), true, JSON.stringify(validate.errors));
  for (const value of [null, [], 'invalid', { '*': { rules: [] } }]) assert.equal(validate(value), false);
});

test('Bash executable overrides come only from user settings; Bash is unavailable without host shells', async t => {
  const f = await fixture(t, { 'bash.windowsPath': 'C:/User/Git/bin/bash.exe' },
    { 'bash.windowsPath': 'C:/Repo/bash.exe', 'bash.linuxPath': '/repo/bash' });
  assert.deepEqual(f.service.readBashConfiguration(), { enabled: true, windowsPath: 'C:/User/Git/bin/bash.exe', linuxPath: '' });
  assert.equal(schema['aigent.bash.enabled'].default, true);
  assert.match(f.service.readBashAvailability().status, /Unavailable/);
  assert.equal(f.service.readAuthorizationState().builtins!.has('bash'), false);
  assert.equal(f.service.readAuthorizationState().builtins!.has('files'), true);
});

test('Reviewer routing and defaults ignore project overrides and save only to user settings', async t => {
  const f = await fixture(t, {
    modelProfiles: [{ ...profile, endpointUrl: 'https://user.test/v1', apiMode: 'chatCompletions', model: 'user-chat-model' }],
    reviewerModel: 'trusted-reviewer', reviewerTimeoutSeconds: 5, permissionMode: 'auto'
  }, {
    modelProfiles: [{ ...profile, endpointUrl: 'https://project.test/v1', apiMode: 'responses', model: 'project-chat-model' }], reviewerModel: 'project-reviewer',
    reviewerEndpointUrl: 'https://project-reviewer.test/v1', reviewerApiMode: 'responses', reviewerTimeoutSeconds: 300, permissionMode: 'always'
  });
  assert.equal(f.service.read().reviewerModel, 'trusted-reviewer');
  assert.equal(f.service.read().reviewerEndpointUrl, '');
  assert.equal(f.service.read().permissionMode, 'auto');
  assert.deepEqual(f.service.readReviewer(), { endpointUrl: 'https://user.test/v1', apiMode: 'chatCompletions', model: 'trusted-reviewer', timeoutSeconds: 5 });

  // Saving writes every reviewer key to user settings, even those the workspace also sets.
  await f.service.save({ ...settings, permissionMode: 'auto', reviewerModel: 'saved-reviewer' });
  const user = await f.readUser();
  for (const key of ['reviewerModel', 'reviewerEndpointUrl', 'reviewerApiMode', 'reviewerTimeoutSeconds']) assert.ok(key in user, key);
  assert.equal((await f.readWorkspace()).reviewerModel, 'project-reviewer');

  // Without user values the reviewer falls back to the defaults, never to the project.
  await f.setUser({});
  f.store.reloadAll();
  assert.deepEqual(f.service.readReviewer(), { endpointUrl: 'https://api.openai.com/v1', apiMode: 'responses', model: 'gpt-4.1', timeoutSeconds: 30 });
  await f.setUser({ reviewerModel: '   ' });
  f.store.reloadAll();
  assert.equal(f.service.readReviewer().model, 'gpt-4.1');
  for (const invalid of [{ reviewerTimeoutSeconds: 0 }, { reviewerTimeoutSeconds: 301 }, { reviewerTimeoutSeconds: '30' },
    { reviewerApiMode: 'unknown' }, { reviewerEndpointUrl: 'file:///bad' }, { reviewerModel: false }]) {
    assert.throws(() => validateSettings({ ...settings, ...invalid }));
    assert.doesNotThrow(() => validateSettings({ ...settings, ...invalid }, false));
  }
});

test('Profile maximum context defaults to unset, validates whole positive tokens, and saves or clears', async t => {
  const f = await fixture(t);
  assert.equal(f.service.read().modelProfiles[0]!.maxContextTokens, null);
  const withContext = (value: unknown) => ({ ...settings, modelProfiles: [{ ...profile, maxContextTokens: value }] });

  // The schema and the validator agree on the allowed values.
  const validate = new Ajv({ strict: false }).compile(schema['aigent.modelProfiles'].items.properties.maxContextTokens);
  for (const value of [null, 1, 65000, Number.MAX_SAFE_INTEGER]) {
    assert.equal(validate(value), true);
    assert.equal(validateSettings(withContext(value)).modelProfiles[0]!.maxContextTokens, value);
  }
  for (const value of [0, -1, 1.5, '65000', Number.MAX_SAFE_INTEGER + 1, NaN, Infinity]) {
    assert.equal(validate(value), false);
    assert.throws(() => validateSettings(withContext(value)), /Maximum context/);
  }

  // Saving writes the value inside the user's profile catalog.
  await f.service.save(withContext(65000));
  assert.equal(((await f.readUser()).modelProfiles as ModelProfile[])[0]!.maxContextTokens, 65000);
  await f.service.save(withContext(null));
  assert.equal(((await f.readUser()).modelProfiles as ModelProfile[])[0]!.maxContextTokens, null);
});

test('Settings without profiles read as the default profile, but cannot be saved', async t => {
  const f = await fixture(t);
  assert.equal(f.service.hasProfiles(), false);
  assert.deepEqual(f.service.read().modelProfiles, [defaultProfile()]);
  assert.throws(() => validateSettings({ ...settings, modelProfiles: [] }), /at least one model profile/);

  // Keys of the removed single-model settings are dropped, not saved.
  const saved = validateSettings({ ...settings, model: 'stray-model', endpointUrl: 'https://stray.test/v1' }) as unknown as Record<string, unknown>;
  assert.equal(saved.model, undefined);
  assert.equal(saved.endpointUrl, undefined);
});

test('Display preferences default sensibly, validate booleans, and save both choices', async t => {
  const f = await fixture(t);
  assert.equal(f.service.read().collapseDetailsOnComplete, false);
  assert.equal(f.service.read().showOtherWorkspaceChats, false);
  for (const key of ['collapseDetailsOnComplete', 'showOtherWorkspaceChats'] as const) {
    const { [key]: _omitted, ...legacySettings } = settings;
    assert.equal(validateSettings(legacySettings)[key], false);
    const validate = new Ajv({ strict: false }).compile(schema[`aigent.${key}`]);
    for (const value of [true, false]) {
      assert.equal(validate(value), true);
      await f.service.save({ ...settings, [key]: value });
      assert.equal((await f.readUser())[key], value);
    }
    for (const value of [null, 'true', 0]) {
      assert.equal(validate(value), false);
      assert.throws(() => validateSettings({ ...settings, [key]: value }), new RegExp(key));
    }
  }
});

test('Theme defaults to system, accepts only known themes, and comes only from user settings', async t => {
  const f = await fixture(t);
  assert.equal(f.service.read().theme, 'system');
  const { theme: _omitted, ...legacySettings } = settings;
  assert.equal(validateSettings(legacySettings).theme, 'system');

  // The schema and the validator agree on the allowed values.
  const validate = new Ajv({ strict: false }).compile(schema['aigent.theme']);
  for (const value of ['system', 'light', 'dark'] as const) {
    assert.equal(validate(value), true);
    await f.service.save({ ...settings, theme: value });
    assert.equal((await f.readUser()).theme, value);
  }
  for (const value of ['Dark', '', null, 1]) {
    assert.equal(validate(value), false);
    assert.throws(() => validateSettings({ ...settings, theme: value }), /theme/);
  }

  // A workspace value is ignored, and saving never writes it to the workspace file.
  await f.setUser({ theme: 'light' });
  await f.setWorkspace({ theme: 'dark' });
  f.store.reloadAll();
  assert.equal(f.service.read().theme, 'light');
  await f.service.save({ ...settings, theme: 'dark' });
  assert.equal((await f.readUser()).theme, 'dark');
});
