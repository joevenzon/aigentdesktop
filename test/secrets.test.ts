import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CredentialStore, type Cipher } from '../src/secrets';
import { JsonMemento } from '../src/memento';
import { profileSecretKey } from '../src/profiles';

/** Stands in for safeStorage: reversible, and visibly not plain text on disk. */
const cipher: Cipher = {
  encrypt: async plain => Buffer.from(Buffer.from(plain, 'utf8').map(byte => byte ^ 0x5a)),
  decrypt: async data => Buffer.from(data.map(byte => byte ^ 0x5a)).toString('utf8')
};

async function directory(t: TestContext): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'aigent-secrets-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test('Credentials are stored encrypted, trimmed, listed by prefix, and removed when blank', async t => {
  const path = join(await directory(t), 'nested', 'secrets.bin');
  const store = new CredentialStore(path, cipher);
  const profileKey = profileSecretKey({ credentialId: 'default', endpointUrl: 'https://api.example.test/v1' });
  assert.match(profileKey, /^aigent\.profile\.default\./);
  assert.equal(await store.get(profileKey), undefined);

  // Values never appear in plain text in the file.
  await store.store(profileKey, '  sk-private  ');
  await store.store('aigent.mcp.github', 'ghp-private');
  await store.store('aigent.mcp.slack', 'xoxb-private');
  assert.equal(await store.get(profileKey), 'sk-private');
  const raw = await readFile(path);
  for (const secret of ['sk-private', 'ghp-private', 'aigent.mcp']) assert.ok(!raw.toString('utf8').includes(secret));
  assert.deepEqual(await store.names('aigent.mcp.'), ['aigent.mcp.github', 'aigent.mcp.slack']);

  // Blank values and deletes remove entries; another store on the same file sees every change.
  await store.store('aigent.mcp.slack', '   ');
  await store.delete('aigent.mcp.github');
  const other = new CredentialStore(path, cipher);
  assert.deepEqual(await other.names('aigent.'), [profileKey]);
  await other.store('aigent.mcp.shared', 'from-other-instance');
  assert.equal(await store.get('aigent.mcp.shared'), 'from-other-instance');
});

test('Concurrent writes in one process are all kept', async t => {
  const store = new CredentialStore(join(await directory(t), 'secrets.bin'), cipher);
  await Promise.all(Array.from({ length: 20 }, (_, index) => store.store(`aigent.mcp.key${index}`, `value${index}`)));
  assert.equal((await store.names('aigent.mcp.')).length, 20);
});

test('A file that cannot be decrypted fails loudly instead of losing stored keys', async t => {
  const path = join(await directory(t), 'secrets.bin');
  await writeFile(path, 'not encrypted with this key');
  const store = new CredentialStore(path, cipher);
  await assert.rejects(store.get('aigent.mcp.any'), /Could not decrypt/);
  await assert.rejects(store.store('aigent.mcp.any', 'value'), /Could not decrypt/);
  assert.equal(await readFile(path, 'utf8'), 'not encrypted with this key');

  // Entries that are not strings are ignored rather than trusted.
  await writeFile(path, await cipher.encrypt(JSON.stringify({ good: 'value', bad: 1, nested: { value: 'x' } })));
  assert.deepEqual(await store.names(''), ['good']);
});

test('JSON state files persist values, remove undefined ones, and tolerate a damaged file', async t => {
  const path = join(await directory(t), 'state.json');
  const state = new JsonMemento(path);
  assert.equal(state.get('activeSession'), undefined);
  await state.update('activeSession', 'chat-1');
  await state.update('accepted', ['a', 'b']);
  assert.deepEqual(new JsonMemento(path).get('accepted'), ['a', 'b']);
  await state.update('activeSession', undefined);
  assert.equal(new JsonMemento(path).get('activeSession'), undefined);
  await writeFile(path, '{ damaged');
  assert.equal(state.get('accepted'), undefined);
  await state.update('accepted', ['c']);
  assert.deepEqual(state.get('accepted'), ['c']);
});
