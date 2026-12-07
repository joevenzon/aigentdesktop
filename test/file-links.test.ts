import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileLinkDestination, findFileReferences, inlineFileReference, parseFileReference } from '../src/file-links';

test('File references parse lines, columns, Windows paths, and explicit ambiguous names', () => {
  assert.deepEqual(parseFileReference('src/agent.ts:30:5'), { path: 'src/agent.ts', line: 30, column: 5 });
  assert.deepEqual(parseFileReference('C:\\work\\agent.ts:30'), { path: 'C:\\work\\agent.ts', line: 30 });
  assert.deepEqual(parseFileReference('@Dockerfile'), { path: 'Dockerfile' });
  assert.deepEqual(parseFileReference('agent.ts:30'), { path: 'agent.ts', line: 30 });
  assert.deepEqual(inlineFileReference('package.json'), { path: 'package.json' });
  assert.deepEqual(inlineFileReference('.gitignore'), { path: '.gitignore' });
  assert.deepEqual(fileLinkDestination('/work/a%20file%20%5Bx%5D.ts:4'), { path: '/work/a file [x].ts', line: 4 });
  assert.deepEqual(fileLinkDestination('/work/a%23%25%5Bx%5D.ts:4'), { path: '/work/a#%[x].ts', line: 4 });
  for (const raw of ['https://example.com/src/a.ts:30', 'mailto:a@b.ts', 'command:run', 'file:///private', '//server/share/a.ts', 'C:relative.ts', 'src/a.ts:0', 'src/a.ts:2:0', 'src/a.ts:9007199254740992', 'src/a.ts\n', 'src/']) {
    assert.equal(parseFileReference(raw, true), undefined, raw);
  }
  for (const raw of ['package.json', 'example.com', 'v1.2.3', 'Dockerfile']) assert.equal(parseFileReference(raw), undefined);
  assert.equal(fileLinkDestination('%ZZ.ts'), undefined);
  assert.equal(parseFileReference('a@b/src/a.ts'), undefined);
  assert.deepEqual(fileLinkDestination('/work/@scope/a.ts'), { path: '/work/@scope/a.ts' });
});

test('Scanning extracts bounded path tokens and preserves punctuation and surrounding prose', () => {
  const text = 'See (src/agent.ts:30), src/agent.ts. @Dockerfile `package.json` @"some folder/a.ts":7 https://host/src/a.ts:3 a@b.com';
  const matches = findFileReferences(text);
  assert.deepEqual(matches.map(match => match.reference), [
    { path: 'src/agent.ts', line: 30 }, { path: 'src/agent.ts' }, { path: 'Dockerfile' },
    { path: 'package.json' }, { path: 'some folder/a.ts', line: 7 }
  ]);
  assert.equal(text.slice(matches[0]!.start, matches[0]!.end), 'src/agent.ts:30');
  assert.equal(findFileReferences('word '.repeat(100000)).length, 0);
});
