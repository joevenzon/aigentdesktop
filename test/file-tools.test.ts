import { test, TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { ApprovalManager, AuthorizationState, PermissionError, ToolAuthorizer } from '../src/approvals';
import { PermissionEngine, requestHash } from '../src/permissions';
import { JsonRecord } from '../src/types';
import { png } from './helpers';

import { FileToolRegistry } from '../src/file-tools/registry';
import { FileSystem } from '../src/file-tools/filesystem';
import { Ripgrep } from '../src/file-tools/ripgrep';
import { findBundledRipgrep } from '../src/ripgrep-path';

// Search with the same bundled ripgrep the app ships.
const ripgrep = findBundledRipgrep(process.cwd());
const signal = () => new AbortController().signal;

/** Supplies real file dispatch and authorization with isolated workspace and sibling roots. */
async function fixture(t: TestContext, policy: unknown = 'allow', timeoutMs = 5_000) {
  const temporary = await mkdtemp(join(tmpdir(), 'aigent-file-tools-'));
  const base = join(temporary, 'workspace'), outside = join(temporary, 'sibling');
  await mkdir(base); await mkdir(outside);
  const state: AuthorizationState = { workspace: base, revision: 'policy', servers: new Map(),
    builtins: new Map([['files', requestHash({ id: 'files', workspaceFolder: base })]]),
    engine: new PermissionEngine([{ source: 'User', value: policy }]) };
  const manager = new ApprovalManager(() => state, () => undefined, () => undefined);
  const registry = new FileToolRegistry(base, manager.forTurn('chat', 'turn', () => 'normal'), timeoutMs, undefined, ripgrep);

  t.after(async () => {
    await registry.close(); manager.dispose();
    assert.equal(dirname(resolve(temporary)), resolve(tmpdir()));
    await rm(temporary, { recursive: true, force: true });
  });
  const call = (name: string, args: JsonRecord = {}) => registry.call(name, args, signal());
  return { base, outside, state, manager, registry, call };
}

/** Waits for an approval or process boundary without assuming a particular disk speed. */
async function until(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  assert.fail('File tool boundary did not become ready.');
}

test('Built-in file tools preserve atomic edits, text pagination, images, and directory results', async t => {
  const f = await fixture(t);
  assert.deepEqual(f.registry.catalog.map(tool => tool.name), ['read', 'edit', 'write', 'grep', 'find', 'ls']);
  await f.call('write', { path: 'sub/text', content: '\ufeffone\r\ntwo\r\nthree' });
  assert.match((await f.call('read', { path: 'sub/text', offset: 2, limit: 1 })).text, /^two\r\n\n\[Truncated.*Next offset: 3/s);
  await f.call('edit', { path: 'sub/text', edits: [{ oldText: 'one', newText: 'two' }, { oldText: 'two', newText: 'next' }] });
  assert.equal(await readFile(join(f.base, 'sub/text'), 'utf8'), '\ufefftwo\r\nnext\r\nthree');

  // Failed replacements must leave the entire original intact and no temporary files behind.
  await assert.rejects(f.call('edit', { path: 'sub/text', edits: [{ oldText: 'missing', newText: '' }] }), /not found/);
  assert.equal((await f.call('read', { path: join(f.base, 'sub/text') })).text, '\ufefftwo\r\nnext\r\nthree');
  assert.deepEqual(await readdir(join(f.base, 'sub')), ['text']);
  assert.match((await f.call('ls')).text, /sub\//);
  assert.match((await f.call('find', { pattern: '*' })).text, /sub\/text/);

  await writeFile(join(f.base, 'image.dat'), Buffer.from(png.split(',')[1]!, 'base64'));
  const image = await f.call('read', { path: 'image.dat' });
  assert.equal(image.images[0]?.dataUrl, png);
  assert.equal(image.images[0]?.name, 'image.dat');
  await writeFile(join(f.base, 'unsupported.bmp'), Buffer.from('BM\0\0'));
  await assert.rejects(f.call('read', { path: 'unsupported.bmp' }), /binary/);
});

test('All built-in file tools deny traversal and junction escapes without changing outside files', async t => {
  const f = await fixture(t);
  await writeFile(join(f.outside, 'secret'), 'outside');
  await symlink(f.outside, join(f.base, 'escape'), 'junction');
  for (const path of ['../sibling', 'escape', f.outside]) {
    for (const [name, args] of [
      ['read', { path: join(path, 'secret') }],
      ['write', { path: join(path, 'secret'), content: 'bad' }],
      ['edit', { path: join(path, 'secret'), edits: [{ oldText: 'outside', newText: 'bad' }] }],
      ['find', { path, pattern: '*' }], ['ls', { path }], ['grep', { path, pattern: 'outside' }]
    ] as Array<[string, JsonRecord]>) {
      await assert.rejects(f.call(name, args), /Access denied/);
    }
  }
  assert.equal(await readFile(join(f.outside, 'secret'), 'utf8'), 'outside');
});

test('File requests validate before approval and dispatch only immutable approved arguments', async t => {
  const f = await fixture(t, 'ask');
  for (const [name, args] of [['read', { path: 'x', limit: 0 }], ['ls', { outside: true }],
    ['grep', { pattern: 'a\nb' }], ['write', { path: 'x', content: 1 }]] as Array<[string, JsonRecord]>) {
    await assert.rejects(f.call(name, args));
    assert.equal(f.manager.cards.length, 0);
  }

  const args = { path: 'approved', content: 'original' };
  const pending = f.registry.call('write', args, signal());
  await until(() => f.manager.cards.length === 1);
  args.content = 'mutated';
  const card = f.manager.cards[0]!;
  assert.equal(card.serverId, '@builtin'); assert.equal(card.kind, 'tool');
  assert.deepEqual(card.source, { kind: 'builtin', id: 'files', context: { workspaceFolder: f.base, confined: true } });
  assert.deepEqual(card.arguments, { path: 'approved', content: 'original' });
  assert.ok(Object.isFrozen(card.arguments));
  f.manager.reply('chat', card.id, 'once'); await pending;
  assert.equal(await readFile(join(f.base, 'approved'), 'utf8'), 'original');
});

test('File policy denial, rejection, and cancellation never mutate the workspace', async t => {
  for (const behavior of ['deny', 'reject', 'cancel']) {
    const f = await fixture(t, behavior === 'deny' ? 'deny' : 'ask');
    const controller = new AbortController();
    const pending = f.registry.call('write', { path: 'target', content: 'bad' }, controller.signal);
    const rejected = assert.rejects(pending);
    if (behavior !== 'deny') {
      await until(() => f.manager.cards.length === 1);
      if (behavior === 'cancel') controller.abort();
      else {
        f.manager.reply('chat', f.manager.cards[0]!.id, behavior === 'reject' ? 'reject' : 'once');
      }
    }
    await rejected;
    assert.deepEqual(await readdir(f.base), []);
  }
});

test('File authorization is rechecked after the dispatch observer and before file access', async t => {
  const f = await fixture(t);
  await assert.rejects(f.registry.call('write', { path: 'target', content: 'bad' }, signal(), {
    dispatched: () => f.manager.invalidate()
  }), /Authorization changed/);
  assert.deepEqual(await readdir(f.base), []);
});

test('File timeouts exclude approval waits and cancel execution; closing cancels pending approvals', async t => {
  const f = await fixture(t, 'ask', 30);
  const pending = f.call('write', { path: 'approved', content: 'ok' });
  await until(() => f.manager.cards.length === 1);
  await new Promise(resolve => setTimeout(resolve, 60));
  f.manager.reply('chat', f.manager.cards[0]!.id, 'once'); await pending;

  // Hold directory I/O until the execution signal expires, keeping the test independent of disk size.
  t.mock.method(FileSystem.prototype, 'directory', (_path: string, signal: AbortSignal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    if (signal.aborted) reject(signal.reason);
  }));
  f.state.engine = new PermissionEngine([{ source: 'User', value: 'allow' }]);
  await assert.rejects(f.call('ls'), /timed out/);

  f.state.engine = new PermissionEngine([{ source: 'User', value: 'ask' }]);
  const waiting = f.call('write', { path: 'closed', content: 'bad' });
  const rejected = assert.rejects(waiting);
  await until(() => f.manager.cards.length === 1);
  await f.registry.close(); await rejected;
  assert.equal(f.manager.cards.length, 0);
  await assert.rejects(f.call('read', { path: 'approved' }), /closed/);
  await assert.rejects(readFile(join(f.base, 'closed')), { code: 'ENOENT' });
});

test('Built-in grep honors ignores, skips binary files, and terminates a running subprocess on close', async t => {
  const f = await fixture(t);
  await writeFile(join(f.base, '.gitignore'), '*.log\n');
  await writeFile(join(f.base, 'visible.txt'), 'needle\nneedle\n');
  await writeFile(join(f.base, 'hidden.log'), 'needle');
  await writeFile(join(f.base, 'binary'), Buffer.from('needle\0'));
  assert.match((await f.call('grep', { pattern: 'needle' })).text, /2 matching lines/);
  assert.match((await f.call('grep', { pattern: 'needle', limit: 1 })).text, /1 matching lines.*global match limit/);
  await assert.rejects(f.call('grep', { pattern: '[' }), /regex|unclosed/);

  // The search lifecycle is observed so closing happens while a real child is owned.
  const search = Ripgrep.prototype.search;
  let active: InstanceType<typeof Ripgrep> | undefined;
  t.mock.method(Ripgrep.prototype, 'search', function (this: InstanceType<typeof Ripgrep>, ...args: Parameters<typeof search>) {
    active = this;
    return search.apply(this, args);
  });
  const running = f.call('grep', { pattern: 'needle' });
  const rejected = assert.rejects(running, /cancelled|closed/i);
  await until(() => !!active && (active as unknown as { children: Set<unknown> }).children.size > 0);
  await f.registry.close(); await rejected;
  assert.equal((active as unknown as { children: Set<unknown> }).children.size, 0);
});

test('Read-only file tools skip default asks in every mode while writes and specific asks still prompt', async t => {
  for (const policy of ['ask', { '*': 'ask' }]) {
    const f = await fixture(t, policy);
    await writeFile(join(f.base, 'text'), 'needle');
    for (const mode of ['normal', 'auto', 'always'] as const) {
      const registry = new FileToolRegistry(f.base, f.manager.forTurn('chat', mode, () => mode,
        async () => assert.fail('Read-only calls need no review.')), 180_000, undefined, ripgrep);
      const methods: string[] = [];
      const observer = { decision: (history: { method: string }) => { methods.push(history.method); } };

      // Every read-only tool dispatches without creating an approval card.
      try {
        assert.equal((await registry.call('read', { path: 'text' }, signal(), observer)).text, 'needle');
        await registry.call('grep', { pattern: 'needle' }, signal(), observer);
        await registry.call('find', { pattern: '*' }, signal(), observer);
        await registry.call('ls', {}, signal(), observer);
        assert.deepEqual(methods, ['read-only', 'read-only', 'read-only', 'read-only']);
        assert.equal(f.manager.cards.length, 0);
      } finally { await registry.close(); }
    }

    // Writes keep asking in Normal mode.
    const pending = f.call('write', { path: 'text', content: 'bad' });
    const rejected = assert.rejects(pending, PermissionError);
    await until(() => f.manager.cards.length === 1);
    f.manager.reply('chat', f.manager.cards[0]!.id, 'reject'); await rejected;
  }

  // A specific selector opts a read-only tool back into approval; denies still win.
  const f = await fixture(t, { '*': 'ask', '@builtin/read': 'ask', '@builtin/ls': 'deny' });
  const pending = f.call('read', { path: 'missing' });
  const rejected = assert.rejects(pending, PermissionError);
  await until(() => f.manager.cards.length === 1);
  f.manager.reply('chat', f.manager.cards[0]!.id, 'reject'); await rejected;
  await assert.rejects(f.call('ls'), /denies/);
});

test('Built-in files support Auto and Always without MCP acceptance while retaining explicit denies', async t => {
  const f = await fixture(t, { '*': 'ask', '@builtin/write': 'deny' });
  await writeFile(join(f.base, 'text'), 'hello');
  for (const mode of ['auto', 'always'] as const) {
    const authorizer: ToolAuthorizer = f.manager.forTurn('chat', mode, () => mode, async request => {
      assert.equal(request.source?.kind, 'builtin');
      return { risk: 'low', explanation: 'This reads a file in the workspace.' };
    });
    const registry = new FileToolRegistry(f.base, authorizer);
    try {
      assert.equal((await registry.call('read', { path: 'text' }, signal())).text, 'hello');
      await assert.rejects(registry.call('write', { path: 'text', content: 'bad' }, signal()), PermissionError);
      assert.equal(f.manager.cards.length, 0);
    } finally { await registry.close(); }
  }
});
