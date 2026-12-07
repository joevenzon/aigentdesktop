import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAssessment, reviewerApiKey, reviewTool, ReviewerSettings } from '../src/reviewer';
import { ToolRequest } from '../src/approvals';
import { sse } from './helpers';

const settings: ReviewerSettings = { endpointUrl: 'https://reviewer.test/v1', apiMode: 'responses', model: 'reviewer', timeoutSeconds: 1 };
const request: ToolRequest = { serverId: 'files', toolName: 'test', arguments: { command: 'npm test' },
  serverFingerprint: 'server', schemaFingerprint: 'schema', description: 'Run a command', inputSchema: { type: 'object' } };
const context = { userRequests: [{ text: 'Fix the bug and test it', imageCount: 0 }], workspace: 'project' };
const assessment = { risk: 'low', explanation: 'This reads a project file without changing it.' } as const;
const responseBody = (apiMode: string, text = JSON.stringify(assessment)) => apiMode === 'responses'
  ? { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }] }
  : { choices: [{ finish_reason: 'stop', message: { content: text } }] };

test('Reviewer uses strict schema output in both formats, with exact context and independent credentials', async () => {
  for (const apiMode of ['responses', 'chatCompletions'] as const) {
    const result = await reviewTool({ ...settings, apiMode }, 'separate-key', context, request, new AbortController().signal,
      async (url, init) => {
        assert.match(String(url), apiMode === 'responses' ? /\/responses$/ : /\/chat\/completions$/);
        assert.equal((init!.headers as any).Authorization, 'Bearer separate-key');
        assert.equal(init!.redirect, 'error');
        const body = JSON.parse(init!.body as string);
        assert.equal(body.model, 'reviewer'); assert.equal(body.stream, true); assert.equal(body.store, false);
        assert.equal(body.tools, undefined);
        const format = apiMode === 'responses' ? body.text.format : body.response_format.json_schema;
        assert.equal(format.strict, true);
        assert.deepEqual(format.schema.properties.risk.enum, ['low', 'med', 'high']);
        assert.deepEqual(Object.keys(format.schema.properties), ['risk', 'explanation']);
        assert.equal(format.schema.properties.explanation.maxLength, 500);
        assert.deepEqual(format.schema.required, ['risk', 'explanation']);
        assert.equal(format.schema.additionalProperties, false);

        // Both provider formats must put intent and supporting-step guidance in the reviewer instructions.
        const prompt = apiMode === 'responses' ? body.instructions : body.messages[0].content;
        assert.match(prompt, /context of the user's requests/);
        assert.match(prompt, /pwd, listing project files, and searching or reading code are low-risk supporting steps/);
        assert.match(prompt, /conflict with explicit restrictions.*at least med/);
        assert.doesNotMatch(prompt, /within_user_request/);

        const input = JSON.parse(apiMode === 'responses' ? body.input : body.messages[1].content);
        assert.deepEqual(input.userRequests, context.userRequests);
        assert.deepEqual(input.tool.arguments, request.arguments);
        assert.equal(input.tool.description, request.description);
        assert.equal(input.workspace, 'project');
        return Response.json(responseBody(apiMode));
      });
    assert.deepEqual(result, assessment);
  }
});

test('Both reviewer API formats receive host-owned Bash execution context', async () => {
  const bash: ToolRequest = { ...request, serverId: '@builtin', toolName: 'bash', source: { kind: 'builtin', id: 'bash', context: {
    shellPath: '/bin/bash', shellType: 'bash', host: 'linux', initialDirectory: '/workspace', currentDirectory: '/workspace/src',
    generation: 'host-generation', startupRequired: false, persistent: true
  } } };
  for (const apiMode of ['responses', 'chatCompletions'] as const) {
    await reviewTool({ ...settings, apiMode }, '', context, bash, new AbortController().signal, async (_url, init) => {
      const body = JSON.parse(init!.body as string);
      const input = JSON.parse(apiMode === 'responses' ? body.input : body.messages[1].content);
      assert.deepEqual(input.tool.source, bash.source);
      assert.equal(input.tool.server, '@builtin');
      return Response.json(responseBody(apiMode));
    });
  }
});

test('Invalid, refused, incomplete, unsupported, and unconfigured reviewer calls fail without an assessment', async () => {
  const signal = new AbortController().signal;
  for (const raw of [{ ...assessment, risk: 'medium' }, { ...assessment, risk: null }, { ...assessment, risk: 0 }, { ...assessment, risk: 'LOW' },
    { ...assessment, within_user_request: true }, { ...assessment, summary: 'Run tests', reason: 'Requested' },
    { ...assessment, explanation: '' }, { ...assessment, explanation: 'x'.repeat(501) },
    { ...assessment, extra: true }, { risk: 'low' }, {}, ['low'], 'low', null]) {
    assert.throws(() => parseAssessment(raw), /invalid assessment/);
  }
  for (const apiMode of ['responses', 'chatCompletions'] as const) {
    const refused = apiMode === 'responses' ? { status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'No' }] }] }
      : { choices: [{ finish_reason: 'stop', message: { refusal: 'No' } }] };
    const incomplete = apiMode === 'responses' ? { ...responseBody(apiMode), status: 'incomplete' }
      : { choices: [{ finish_reason: 'length', message: { content: JSON.stringify(assessment) } }] };
    for (const body of [refused, incomplete, responseBody(apiMode, 'not json'), responseBody(apiMode, '{}')]) {
      await assert.rejects(reviewTool({ ...settings, apiMode }, '', context, request, signal, async () => Response.json(body)));
    }
  }
  await assert.rejects(reviewTool(settings, '', context, request, signal, async () => new Response('private upstream error', { status: 400 })), /HTTP 400/);
  const unused = async () => { assert.fail('An unconfigured request must not be sent.'); return Response.json({}); };
  await assert.rejects(reviewTool({ ...settings, model: '' }, '', context, request, signal, unused), /Configure a reviewer/);
  await assert.rejects(reviewTool({ ...settings, endpointUrl: 'https://api.openai.com/v1' }, '', context, request, signal, unused), /API key/);
  await assert.rejects(reviewTool(settings, '', { ...context, userRequests: [{ text: 'a'.repeat(200001), imageCount: 0 }] }, request, signal, unused), /too large/);
});

test('Reviewer timeout and cancellation abort the request; credentials never cross endpoint boundaries', async () => {
  const fetcher: typeof fetch = async (_url, init) => new Promise((_resolve, reject) => {
    init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true });
  });
  const keepAlive = setTimeout(() => undefined, 2000);
  try { await assert.rejects(reviewTool(settings, '', context, request, new AbortController().signal, fetcher), { name: 'TimeoutError' }); }
  finally { clearTimeout(keepAlive); }
  const controller = new AbortController();
  const pending = reviewTool(settings, '', context, request, controller.signal, fetcher);
  controller.abort(); await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(reviewerApiKey(settings, 'https://main.test/v1', 'main-secret'), '');
  assert.equal(reviewerApiKey(settings, 'https://reviewer.test/v1/chat/completions', 'main-secret'), 'main-secret');
  assert.equal(reviewerApiKey(settings, 'https://reviewer.test/v2', 'main-secret'), '');
  assert.equal(reviewerApiKey(settings, settings.endpointUrl, 'main-secret', 'separate-secret'), 'separate-secret');
});

test('Streamed reviewer replies report progress in both formats and fail closed when the stream ends early', async () => {
  const text = JSON.stringify(assessment), half = Math.floor(text.length / 2);
  const streams = {
    responses: [
      { type: 'response.output_text.delta', output_index: 0, delta: text.slice(0, half) },
      { type: 'response.output_text.delta', output_index: 0, delta: text.slice(half) },
      { type: 'response.completed', response: responseBody('responses') }
    ],
    chatCompletions: [
      { choices: [{ index: 0, delta: { content: text.slice(0, half) } }] },
      { choices: [{ index: 0, delta: { content: text.slice(half) }, finish_reason: 'stop' }] }, '[DONE]'
    ]
  };
  for (const apiMode of ['responses', 'chatCompletions'] as const) {
    const progress: Array<{ respondingAt?: number; outputChars: number }> = [];
    const result = await reviewTool({ ...settings, apiMode }, '', context, request, new AbortController().signal,
      async () => sse(streams[apiMode]), update => progress.push(update));
    assert.deepEqual(result, assessment);
    assert.deepEqual(progress.map(update => update.outputChars), [half, text.length]);
    assert.ok(progress.every(update => update.respondingAt !== undefined));

    // A stream cut off before completion must never yield an assessment.
    await assert.rejects(reviewTool({ ...settings, apiMode }, '', context, request, new AbortController().signal,
      async () => sse(streams[apiMode].slice(0, 1))), /incomplete/);
  }
});
