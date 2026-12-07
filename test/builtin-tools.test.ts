import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApprovalManager, AuthorizationState } from '../src/approvals';
import { BashAvailability, discoverBash } from '../src/bash';
import { BuiltinToolRegistry } from '../src/builtin-tools';
import { PermissionEngine } from '../src/permissions';
import type { ShellSessions } from '../src/shell';
import { CompositeToolRegistry } from '../src/tools';

/** Records shell use; any acquire means the registry tried to run Bash. */
function recordingShells(): ShellSessions & { acquired: number } {
  return {
    acquired: 0,
    async acquire() { this.acquired++; throw new Error('No shell in this test.'); },
    reset() { return false; }, resetAll() {}, dispose() {},
    onDidLoseState() { return { dispose() {} }; }
  };
}

test('Composite catalogs route MCP and built-ins and reject collisions; unavailable Bash is not advertised or run', async () => {
  const state: AuthorizationState = { workspace: 'workspace', revision: '1', servers: new Map(),
    builtins: new Map([['bash', 'fingerprint']]), engine: new PermissionEngine([{ source: 'User', value: 'allow' }]) };
  const manager = new ApprovalManager(() => state, () => undefined, () => undefined);
  const shells = recordingShells();
  let availability: BashAvailability = { status: 'Ready', source: { shellPath: '/bin/bash', shellType: 'bash', shellArgs: [],
    initialDirectory: '/', host: 'linux', fingerprint: 'fingerprint' } };
  const registry = () => new BuiltinToolRegistry(shells, 'chat', 'Title', 100, () => availability,
    manager.forTurn('chat', 'turn', () => 'normal'));

  // Built-ins and MCP tools share one catalog; duplicate names are rejected.
  const builtin = registry();
  const mcp = { definitions: [{ name: 'mcp_tool', description: '', parameters: {} }],
    call: async () => ({ text: 'mcp', images: [], isError: false }) };
  const composite = new CompositeToolRegistry([builtin, mcp]);
  assert.deepEqual(composite.definitions.map(tool => tool.name), ['bash', 'mcp_tool']);
  assert.equal((await composite.call('mcp_tool', {}, new AbortController().signal)).text, 'mcp');
  assert.throws(() => new CompositeToolRegistry([builtin, builtin]), /Duplicate/);

  // Unavailable Bash is neither advertised nor run, even by a registry created while it was available.
  availability = { status: 'Unavailable' };
  assert.equal(registry().definitions.length, 0);
  await assert.rejects(builtin.call('bash', { command: 'pwd' }, new AbortController().signal));
  assert.equal(shells.acquired, 0);
  manager.dispose();
});

test('Bash source selection rejects unsupported hosts, relative overrides, WSL and launchers', () => {
  const config = { enabled: true, windowsPath: '', linuxPath: '' };
  const host = { platform: 'darwin', home: '/', path: '', environment: {} };
  assert.equal(discoverBash(config, 'workspace', undefined, host).source, undefined);
  assert.equal(discoverBash({ ...config, enabled: false }, 'workspace', undefined, host).source, undefined);
  assert.equal(discoverBash({ ...config, linuxPath: 'relative/bash' }, 'workspace', undefined, { ...host, platform: 'linux' }).source, undefined);
  if (process.platform === 'win32') {
    assert.equal(discoverBash({ ...config, windowsPath: 'C:/Windows/System32/bash.exe' }, 'workspace', undefined,
      { ...host, platform: 'win32' }).source, undefined);
  }
});
