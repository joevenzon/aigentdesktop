import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalJson, PermissionEngine, policyRevision, requestHash, resolvePointer, validatePermission, wildcard } from '../src/permissions';

const evaluate = (value: unknown, args = {}, tool = 'read') =>
  new PermissionEngine([{ source: 'User', value }]).evaluate('files', tool, args);

test('Permissions default to ask and select the last whole tool policy, regardless of specificity', () => {
  assert.equal(evaluate({}).action, 'ask');
  assert.equal(evaluate({ 'files/read': 'deny', '*': 'allow' }).action, 'allow');
  assert.equal(evaluate({ '*': 'allow', 'files/*': { default: 'ask', rules: [] } }).action, 'ask');
  assert.deepEqual(evaluate({ '*': 'ask', 'files/read': 'allow' }).trace,
    [{ source: 'User', selector: 'files/read', action: 'allow' }]);
});

test('Argument predicates are conjunctive and ordered; missing and type-invalid values never match', () => {
  const policy = {
    'files/*': {
      default: 'ask', rules: [
        { arguments: { '/path': { glob: 'docs/*' }, '/enabled': { equals: true } }, action: 'allow' },
        { arguments: { '/path': { glob: '*.env*' } }, action: 'deny' },
        { arguments: { '/path': { glob: '*.env.example' } }, action: 'allow' }
      ]
    }
  };
  assert.equal(evaluate(policy, { path: 'docs/nested/file', enabled: true }).action, 'allow');
  for (const args of [{ path: 'docs/a' }, { path: 'docs/a', enabled: 'true' }, { path: ['docs/a'], enabled: true }]) {
    assert.equal(evaluate(policy, args).action, 'ask');
  }
  assert.equal(evaluate(policy, { path: 'docs/.env' }).action, 'deny');
  assert.equal(evaluate(policy, { path: 'docs/.env.example' }).action, 'allow');
  assert.equal(evaluate(policy, { path: 'docs/.env.example' }).trace[0]!.rule, 2);
});

test('JSON Pointers decode escaped keys, support explicit array indexes, and reject unsafe traversal', () => {
  const data = { 'a/b': { '~key': [null, false, 2] }, '': 'empty' };
  assert.equal(resolvePointer(data, '/a~1b/~0key/1'), false);
  assert.equal(resolvePointer(data, '/a~1b/~0key/0'), null);
  assert.equal(resolvePointer(data, '/a~1b/~0key/01'), undefined);
  assert.equal(resolvePointer(data, '/a~1b/~0key/length'), undefined);
  assert.equal(resolvePointer(data, '/'), 'empty');
  assert.equal(resolvePointer({}, '/toString'), undefined);
  for (const pointer of ['path', '/bad~2escape', '/__proto__/x', '/constructor', '/prototype']) {
    assert.throws(() => resolvePointer(data, pointer));
  }
});

test('Wildcards are case sensitive, treat regex characters literally, and preserve tool-name slashes', () => {
  assert.equal(wildcard('docs/*', 'docs/a/b'), true);
  assert.equal(wildcard('a?', 'a'), false);
  assert.equal(wildcard('a?', 'ab'), true);
  assert.equal(wildcard('[a].*', '[a].xyz'), true);
  assert.equal(wildcard('[a].*', 'a.xyz'), false);
  assert.equal(evaluate({ 'Files/*': 'allow' }).action, 'ask');
  assert.equal(evaluate({ 'files/nested/*': 'allow' }, {}, 'nested/name').action, 'allow');
  assert.equal(wildcard('**', 'a/b'), true);
  assert.throws(() => wildcard('*a'.repeat(256), 'x'.repeat(10000), { remaining: 10 }), /work limit/);
});

test('User policy and independent restriction layers compose deny > ask > allow with source traces', () => {
  const engine = new PermissionEngine([
    { source: 'User', value: { 'files/*': 'allow', 'github/*': 'deny' } },
    { source: 'Workspace', value: { 'files/write': 'ask', 'github/create': 'allow' } },
    { source: 'Folder', value: { 'files/delete': 'deny' } }
  ]);
  assert.equal(engine.evaluate('files', 'read', {}).action, 'allow');
  assert.equal(engine.evaluate('files', 'write', {}).action, 'ask');
  assert.equal(engine.evaluate('files', 'delete', {}).action, 'deny');
  assert.equal(engine.evaluate('github', 'create', {}).action, 'deny');
  assert.equal(engine.evaluate('other', 'tool', {}).action, 'ask');
  assert.equal(new PermissionEngine([{ source: 'User', value: 'ask' }, { source: 'Project', value: 'allow' }])
    .evaluate('files', 'read', {}).action, 'ask');
});

test('Startup is skipped only when a complete policy layer proves all future tools denied', () => {
  const engine = (value: unknown) => new PermissionEngine([{ source: 'User', value }]);
  assert.equal(engine('deny').deniesAllTools('files'), true);
  assert.equal(engine({ 'files/*': 'deny' }).deniesAllTools('files'), true);
  assert.equal(engine({ 'files/read': 'deny' }).deniesAllTools('files'), false);
  assert.equal(engine({ '*': 'deny', 'files/read': 'allow' }).deniesAllTools('files'), false);
  assert.equal(engine({ 'files/read': 'allow', '*': 'deny' }).deniesAllTools('files'), true);
  assert.equal(engine({ 'files/*': { default: 'deny', rules: [
    { arguments: { '/path': { equals: 'docs' } }, action: 'allow' }
  ] } }).deniesAllTools('files'), false);
});

test('Invalid policy is rejected with its source and location instead of authorizing calls', () => {
  for (const value of [null, [], 'yes', { read: 'allow' }, { '*': 'ALLOW' },
    { '*': { rules: [] } }, { '*': { default: 'ask', rules: [], extra: true } },
    { '*': { default: 'ask', rules: [{ arguments: {}, action: 'allow' }] } },
    ...[{ glob: '*', equals: 'x' }, { equals: {} }, { glob: 1 }, { equals: NaN }].map(predicate =>
      ({ '*': { default: 'ask', rules: [{ arguments: { '/path': predicate }, action: 'allow' }] } }))]) {
    assert.throws(() => validatePermission(value, 'Workspace'), /Workspace/);
  }
});

test('Canonical hashes ignore object order but retain array order and scalar types; policy revisions retain rule order', () => {
  assert.equal(requestHash({ b: [1, { y: false, x: null }], a: 'x' }), requestHash({ a: 'x', b: [1, { x: null, y: false }] }));
  assert.notEqual(requestHash([1, 2]), requestHash([2, 1]));
  assert.notEqual(requestHash({ a: 1 }), requestHash({ a: '1' }));
  assert.notEqual(policyRevision([{ source: 'User', value: { '*': 'deny', 'files/*': 'allow' } }]),
    policyRevision([{ source: 'User', value: { 'files/*': 'allow', '*': 'deny' } }]));
  assert.equal(canonicalJson(JSON.parse('{"__proto__":{"x":1},"a":2}')), '{"__proto__":{"x":1},"a":2}');
  assert.throws(() => canonicalJson({ x: undefined }));
  assert.throws(() => canonicalJson({ x: 'a'.repeat(1048576) }));
});
