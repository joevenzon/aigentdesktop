import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileToolSchema } from '../src/schema';

test('MCP schema validation preserves arguments without defaults, coercion, or field removal', () => {
  const validate = compileToolSchema({ type: 'object', properties: { n: { type: 'number', default: 2 } }, additionalProperties: false });
  const args = {}; validate(args); assert.deepEqual(args, {});
  assert.throws(() => validate({ n: '2' }), /Invalid MCP arguments/);
  assert.throws(() => validate({ other: true }), /Invalid MCP arguments/);
  assert.throws(() => compileToolSchema({ type: 'invalid-type' }));
  assert.throws(() => compileToolSchema({ type: 'object', $async: true }), /Asynchronous/);
});

test('MCP validators understand 2020 tuples and isolate schemas even when $id collides', () => {
  const first = compileToolSchema({
    $id: 'https://schema.test/tool', type: 'object', properties: {
      value: { type: 'array', prefixItems: [{ type: 'string' }], items: false }
    }
  });
  first({ value: ['text'] }); assert.throws(() => first({ value: [1] }));
  const second = compileToolSchema({ $id: 'https://schema.test/tool', type: 'object', required: ['different'] });
  assert.throws(() => second({ value: ['text'] }));
  assert.doesNotThrow(() => first({ value: ['text'] }));
});
