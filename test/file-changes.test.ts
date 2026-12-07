import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { countLineChanges, FileChanges } from '../src/file-changes';
import { FileSystem } from '../src/file-tools/filesystem';
import { discover } from '../src/file-tools/discovery';
import { writeTool } from '../src/file-tools/tools/write';
import { editTool } from '../src/file-tools/tools/edit';

/** Supplies an isolated workspace, app-data storage outside it, and a tracked filesystem. */
async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'aigent-file-changes-'));
  const workspace = join(directory, 'workspace'), storage = join(directory, 'app-data', 'changes');
  await mkdir(workspace);
  const id = randomUUID();
  let notifications = 0;
  const tracker = await FileChanges.create(workspace, storage, id, () => { notifications++; });
  const files = await FileSystem.create(workspace, false, tracker);

  t.after(async () => {
    await files.drain();
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, workspace, storage, id, tracker, files, notifications: () => notifications };
}

test('Line counts handle replacements, repeated lines, blank lines, CRLF, and EOF changes', () => {
  for (const [original, current, added, removed] of [
    ['', '', 0, 0], ['', 'one\ntwo\n', 2, 0], ['one\ntwo\n', '', 0, 2],
    ['a\nb\nc\n', 'a\nnew\nc\n', 1, 1], ['x\nx\ny\n', 'x\ny\ny\n', 1, 1],
    ['a\n\nb\n', 'a\nb\n', 0, 1], ['a\r\nb\r\n', 'a\r\nc\r\n', 1, 1],
    ['a', 'a\n', 1, 1], ['\n', '', 0, 1]
  ] as const) assert.deepEqual(countLineChanges(original, current), { added, removed });

  // Large rewrites with a shared separator should not search paths through all unmatched lines.
  const oldLines = Array.from({ length: 10_000 }, (_, index) => `before ${index}\n`);
  const newLines = Array.from({ length: 10_000 }, (_, index) => `after ${index}\n`);
  oldLines.splice(5_000, 0, '\n'); newLines.splice(5_000, 0, '\n');
  assert.deepEqual(countLineChanges(oldLines.join(''), newLines.join('')), { added: 10_000, removed: 10_000 });

  // Cross-check shortest paths against an independent LCS calculation over varied repeated lines.
  let seed = 19;
  const random = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed; };
  for (let sample = 0; sample < 300; sample++) {
    const before = Array.from({ length: random() % 12 }, () => `${random() % 4}\n`);
    const after = Array.from({ length: random() % 12 }, () => `${random() % 4}\n`);
    const table = Array.from({ length: before.length + 1 }, () => new Array<number>(after.length + 1).fill(0));

    for (let i = 1; i <= before.length; i++) {
      for (let j = 1; j <= after.length; j++) {
        table[i]![j] = before[i - 1] === after[j - 1] ? table[i - 1]![j - 1]! + 1
          : Math.max(table[i - 1]![j]!, table[i]![j - 1]!);
      }
    }
    const common = table[before.length]![after.length]!;
    assert.deepEqual(countLineChanges(before.join(''), after.join('')),
      { added: after.length - common, removed: before.length - common });
  }
});

test('Edits preserve the first bytes, show net counts, recover on reopen, and hide reversions', async t => {
  const f = await fixture(t);
  const original = '\ufeffone\r\ntwo\r\n';
  await writeFile(join(f.workspace, 'test.txt'), original);
  assert.deepEqual(await readdir(f.workspace), ['test.txt']);

  await editTool(f.files, { path: 'test.txt', edits: [{ oldText: 'one', newText: 'first' }] });
  await writeTool(f.files, { path: 'test.txt', content: '\ufefffirst\r\nsecond\r\nthird\r\n' });
  const [change] = await f.tracker.list();
  assert.equal(change!.added, 3); assert.equal(change!.removed, 2);
  assert.equal((await f.tracker.original(change!.id)).toString('utf8'), original);
  assert.equal(f.notifications(), 2);

  const reopened = await FileChanges.create(f.workspace, f.storage, f.id);
  assert.deepEqual(await reopened.list(), [change]);
  assert.equal((await reopened.original(change!.id)).toString('utf8'), original);

  // Originals live in app data, never in the workspace.
  const storage = join(f.storage, f.id);
  assert.deepEqual((await readdir(storage)).sort(), [`${change!.id}.original`, 'manifest.json'].sort());
  assert.deepEqual(await readdir(f.workspace), ['test.txt']);

  // Restoration hides the row while retaining the baseline for later edits in the same chat.
  await writeTool(f.files, { path: 'test.txt', content: original });
  assert.deepEqual(await f.tracker.list(), []);
  await editTool(f.files, { path: 'test.txt', edits: [{ oldText: 'two', newText: 'last' }] });
  assert.equal((await f.tracker.original(change!.id)).toString('utf8'), original);
  assert.deepEqual((await f.tracker.list()).map(({ added, removed }) => ({ added, removed })), [{ added: 1, removed: 1 }]);
});

test('New files use empty originals, parallel writes keep both entries, and chats stay independent', async t => {
  const f = await fixture(t);
  await Promise.all([
    writeTool(f.files, { path: 'new.txt', content: 'new\n' }),
    writeTool(f.files, { path: 'sub/empty.txt', content: '' })
  ]);
  const changes = await f.tracker.list();
  assert.deepEqual(changes.map(({ path, added, removed }) => ({ path, added, removed })), [
    { path: 'new.txt', added: 1, removed: 0 }, { path: 'sub/empty.txt', added: 0, removed: 0 }
  ]);
  assert.equal((await f.tracker.original(changes[0]!.id)).length, 0);
  assert.deepEqual(await (await FileChanges.create(f.workspace, f.storage, f.id)).list(), changes);

  const other = await FileChanges.create(f.workspace, f.storage, randomUUID());
  assert.deepEqual(await other.list(), []);
  const otherFiles = await FileSystem.create(f.workspace, false, other);
  await writeTool(otherFiles, { path: 'new.txt', content: 'another\n' });
  assert.equal((await other.original(changes[0]!.id)).toString(), 'new\n');
  assert.equal((await f.tracker.original(changes[0]!.id)).length, 0);
  await assert.rejects(other.target('../../secret'), /not tracked/);

  const found = [];
  for await (const file of discover(f.files, '.')) found.push(file.relative);
  assert.deepEqual(found, ['new.txt', 'sub/empty.txt']);
});

test('Failed edits and cancelled writes do not publish changes or damage their target', async t => {
  const f = await fixture(t);
  await writeFile(join(f.workspace, 'existing'), 'old');
  await assert.rejects(editTool(f.files, { path: 'existing', edits: [{ oldText: 'missing', newText: 'new' }] }), /not found/);
  assert.deepEqual(await f.tracker.list(), []);
  assert.equal(f.notifications(), 0);
  assert.deepEqual(await readdir(f.workspace), ['existing']);

  // A conflict introduced during snapshot persistence must still abort before the rename.
  const conflictFiles = await FileSystem.create(f.workspace, false, {
    beforeReplace: async (target, original) => {
      await f.tracker.beforeReplace(target, original);
      await writeFile(target.canonical, 'external');
    }, afterReplace: async () => { assert.fail('Conflicted write must not publish.'); }
  });
  await assert.rejects(writeTool(conflictFiles, { path: 'existing', content: 'new' }), /changed externally/);
  assert.equal(await readFile(join(f.workspace, 'existing'), 'utf8'), 'external');
  assert.deepEqual(await f.tracker.list(), []);

  // A retry compares against the version before the first successful edit.
  await writeTool(f.files, { path: 'existing', content: 'successful' });
  const [change] = await f.tracker.list();
  assert.equal((await f.tracker.original(change!.id)).toString(), 'external');
  assert.equal(f.notifications(), 1);

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(writeTool(f.files, { path: 'cancelled', content: 'new' }, controller.signal), /cancelled/i);
  assert.equal(f.notifications(), 1);
});

test('A file created while its original is being saved cannot be overwritten', async t => {
  const f = await fixture(t);
  const files = await FileSystem.create(f.workspace, false, {
    beforeReplace: async (target, original) => {
      await f.tracker.beforeReplace(target, original);
      await writeFile(target.canonical, 'external creation');
    }, afterReplace: async () => { assert.fail('Conflicted creation must not publish.'); }
  });
  await assert.rejects(writeTool(files, { path: 'new', content: 'agent creation' }), /appeared before creation/);
  assert.equal(await readFile(join(f.workspace, 'new'), 'utf8'), 'external creation');
  assert.deepEqual(await f.tracker.list(), []);
});

test('Unsafe snapshot storage prevents mutations and binary originals retain their exact bytes', async t => {
  const f = await fixture(t);
  const binary = Buffer.from([0, 255, 1, 2]);
  await writeFile(join(f.workspace, 'binary'), binary);
  await writeTool(f.files, { path: 'binary', content: 'text' });
  const [change] = await f.tracker.list();
  assert.equal(change!.binary, true);
  assert.deepEqual(await f.tracker.original(change!.id), binary);
  // A chat storage folder that links elsewhere is refused before anything is read through it.
  const linkedId = randomUUID();
  await symlink(f.workspace, join(f.storage, linkedId), 'junction');
  await assert.rejects(FileChanges.create(f.workspace, f.storage, linkedId), /outside base folder|symbolic links/);

  // A storage file in place of the chat's storage directory must leave live workspace contents unchanged.
  await writeFile(join(f.workspace, 'existing'), 'original');
  const blockedId = randomUUID();
  const blocked = await FileChanges.create(f.workspace, f.storage, blockedId);
  await writeFile(join(f.storage, blockedId), 'obstruction');
  const blockedFiles = await FileSystem.create(f.workspace, false, blocked);
  await assert.rejects(writeTool(blockedFiles, { path: 'existing', content: 'replacement' }));
  assert.equal(await readFile(join(f.workspace, 'existing'), 'utf8'), 'original');
});
