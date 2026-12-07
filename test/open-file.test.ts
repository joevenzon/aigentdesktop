import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveFileReference } from '../src/open-file';

/** Creates a workspace with one nested file and one file whose name contains a space. */
async function workspace(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'aigent-open-file-'));
  await mkdir(join(directory, 'src'));
  await writeFile(join(directory, 'src', 'a.ts'), '');
  await writeFile(join(directory, 'a file.ts'), '');
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('File clicks resolve relative paths against the workspace and keep 1-based positions', async t => {
  const root = await workspace(t);
  assert.deepEqual(await resolveFileReference({ path: 'src/a.ts', line: 30, column: 5 }, root),
    { path: join(root, 'src/a.ts'), line: 30, column: 5 });
  assert.deepEqual(await resolveFileReference({ path: 'src\\a.ts', line: 2 }, root), { path: join(root, 'src/a.ts'), line: 2 });

  // Absolute paths open directly, with or without a position.
  const absolute = join(root, 'a file.ts');
  assert.deepEqual(await resolveFileReference({ path: absolute }, root), { path: absolute });
});

test('File clicks reject malformed messages, folders, and missing files', async t => {
  const root = await workspace(t);
  for (const input of [{ path: 'command:run' }, { path: 'file:///private' }, { path: '//host/a.ts' }, { path: 'src/a.ts:30' },
    { path: 'src/a.ts', line: 0 }, { path: 'src/a.ts', line: '30' }, { path: 'src/a.ts', column: 5 }]) {
    await assert.rejects(resolveFileReference(input as never, root));
  }
  await assert.rejects(resolveFileReference({ path: 'missing.ts' }, root), /File not found/);
  await assert.rejects(resolveFileReference({ path: 'src' }, root), /Not a file/);
});
