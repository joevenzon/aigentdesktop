import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeViewText, readViewText, ViewerTabs } from '../src/viewer-documents';

/** Creates an empty temporary folder that is removed after the test. */
async function folder(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aigent-viewer-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('Viewer text decodes UTF-8 and UTF-16 with byte order marks and refuses binary content', () => {
  assert.deepEqual(decodeViewText(Buffer.from('plain ✓\n')), { text: 'plain ✓\n' });
  assert.deepEqual(decodeViewText(Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from('bom')])), { text: 'bom' });

  // UTF-16 in both byte orders, each with its byte order mark.
  assert.deepEqual(decodeViewText(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('wide ✓', 'utf16le')])), { text: 'wide ✓' });
  const bigEndian = Buffer.from('big', 'utf16le');
  for (let index = 0; index < bigEndian.length; index += 2) [bigEndian[index], bigEndian[index + 1]] = [bigEndian[index + 1]!, bigEndian[index]!];
  assert.deepEqual(decodeViewText(Buffer.concat([Buffer.from([0xfe, 0xff]), bigEndian])), { text: 'big' });

  // NUL bytes mark binary content, which is never shown as text.
  const binary = decodeViewText(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
  assert.equal(binary.text, '');
  assert.match(binary.notice!, /binary/);
});

test('Viewer reads files and explains missing, oversized, and non-file paths instead of failing', async t => {
  const root = await folder(t);
  await writeFile(join(root, 'a.ts'), 'export const a = 1;\n');
  await writeFile(join(root, 'big.txt'), 'x'.repeat(2048));

  assert.deepEqual(await readViewText(join(root, 'a.ts')), { text: 'export const a = 1;\n' });
  assert.match((await readViewText(join(root, 'missing.ts'))).notice!, /does not exist/);
  assert.match((await readViewText(join(root, 'a.ts', 'below-a-file'))).notice!, /does not exist/);
  assert.match((await readViewText(root)).notice!, /not a file/);

  // A file over the limit is not read; its notice names both sizes.
  const big = await readViewText(join(root, 'big.txt'), 1024);
  assert.equal(big.text, '');
  assert.match(big.notice!, /too large/);
  assert.deepEqual(await readViewText(join(root, 'big.txt'), 2048), { text: 'x'.repeat(2048) });
});

test('Viewer tabs reuse one tab per file and kind, track the active tab, and close the oldest beyond the limit', () => {
  const tabs = new ViewerTabs('win32', 3);

  // The same file reuses its tab, even with different case and slashes on Windows; a diff gets its own tab.
  const first = tabs.open('file', 'C:\\work\\a.ts', 'a.ts').document;
  const again = tabs.open('file', 'c:/WORK/a.ts', 'a.ts').document;
  assert.equal(again.id, first.id);
  const diff = tabs.open('diff', 'C:\\work\\a.ts', 'a.ts (Chat original ↔ Current)', 'old').document;
  assert.notEqual(diff.id, first.id);
  assert.equal(diff.original, 'old');
  assert.equal(tabs.active?.id, diff.id);
  assert.equal(tabs.forPath('C:\\work\\A.ts').length, 2);
  assert.deepEqual(tabs.paths(), ['c:/WORK/a.ts']);

  // Reopening a diff replaces its original; a file tab never carries one.
  assert.equal(tabs.open('diff', 'C:\\work\\a.ts', 'a.ts', 'newer').document.original, 'newer');
  assert.equal(tabs.get(first.id)!.original, undefined);

  // Opening past the limit closes the least recently opened tab.
  tabs.open('file', 'C:\\work\\b.ts', 'b.ts');
  const { closed } = tabs.open('file', 'C:\\work\\c.ts', 'c.ts');
  assert.deepEqual(closed.map(item => item.id), [first.id]);
  assert.equal(tabs.list().length, 3);

  // Closing the active tab activates the most recently opened remaining tab.
  const c = tabs.active!;
  assert.equal(tabs.select(diff.id), true);
  assert.equal(tabs.select('unknown'), false);
  tabs.close(diff.id);
  assert.equal(tabs.active?.id, c.id);
  assert.equal(tabs.close('unknown'), undefined);
  tabs.clear();
  assert.equal(tabs.active, undefined);
  assert.deepEqual(tabs.paths(), []);
});

test('Viewer tabs compare paths by case on platforms with case-sensitive file systems', () => {
  const tabs = new ViewerTabs('linux');
  const lower = tabs.open('file', '/work/a.ts', 'a.ts').document;
  const upper = tabs.open('file', '/work/A.ts', 'A.ts').document;
  assert.notEqual(lower.id, upper.id);
});
