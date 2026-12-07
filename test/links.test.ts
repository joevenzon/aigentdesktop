import { test } from 'node:test';
import assert from 'node:assert/strict';
import { safeLinkUrl } from '../src/links';

test('Link validation permits web and email links while rejecting executable or relative destinations', () => {
  assert.equal(safeLinkUrl('https://example.com/path?q=1'), 'https://example.com/path?q=1');
  assert.equal(safeLinkUrl('http://localhost:3000'), 'http://localhost:3000/');
  assert.equal(safeLinkUrl('mailto:hello@example.com'), 'mailto:hello@example.com');
  for (const url of ['javascript:alert(1)', 'command:run', 'data:text/html,<script>', 'file:///private', '//example.com', '../file', 'mailto:', 'java\nscript:alert(1)', undefined]) {
    assert.equal(safeLinkUrl(url), undefined);
  }
});
