import { test } from 'node:test';
import assert from 'node:assert/strict';
import { truncateToolResultText } from '../src/tool-results';

test('Tool result limits preserve short, exact-limit, empty, and unlimited text', () => {
  for (const [text, limit] of [['', 5], ['short', 10], ['exact', 5], ['unlimited', 0]] as const) {
    assert.equal(truncateToolResultText(text, limit), text);
  }
});

test('Truncation retains a prefix and reports omitted text without splitting emoji', () => {
  assert.equal(truncateToolResultText('abcdef', 3),
    'abc\n\n[Tool result truncated: showing 3 of 6 characters; 3 characters omitted. Request a smaller or more specific result if needed.]');
  const text = truncateToolResultText('a😀b', 2);
  assert.ok(text.startsWith('a\n\n[Tool result truncated:'));
  assert.match(text, /showing 1 of 4 characters; 3 characters omitted/);
  assert.ok(!text.includes('\ud83d'));
});
