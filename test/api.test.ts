import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApiClient, apiUrl, normalizeUsage, requestBody, toChatMessages } from '../src/api';
import { addUsage, ModelDelta, zeroUsage } from '../src/types';
import { readSse } from '../src/sse';
import { outputMessage, png, turnSettings, sse } from './helpers';

test('Missing reasoning usage stays unknown while reported counts, including zero, remain exact', () => {
  assert.equal(normalizeUsage(undefined), undefined);
  for (const mode of ['responses', 'chatCompletions'] as const) {
    const raw = mode === 'responses' ? { input_tokens: 20, output_tokens: 8 } : { prompt_tokens: 20, completion_tokens: 8 };
    const detailsKey = mode === 'responses' ? 'output_tokens_details' : 'completion_tokens_details';
    const missing = normalizeUsage(raw)!;
    assert.deepEqual(missing, { input: 20, output: 8, total: 28, cached: 0, reasoning: null });
    assert.equal(normalizeUsage({ ...raw, [detailsKey]: { reasoning_tokens: null } })!.reasoning, null);
    for (const reasoning of [0, 5]) {
      const reported = normalizeUsage({ ...raw, [detailsKey]: { reasoning_tokens: reasoning } })!;
      assert.equal(reported.reasoning, reasoning);
      assert.equal(addUsage(zeroUsage(), reported).reasoning, reasoning);
      for (const total of [addUsage(missing, reported), addUsage(reported, missing)]) {
        assert.equal(total.reasoning, null); assert.equal(total.total, 56);
      }
    }
  }
});

test('Both API modes retain unknown reasoning usage for streamed and JSON replies with thinking text', async () => {
  for (const apiMode of ['responses', 'chatCompletions'] as const) {
    for (const streaming of [false, true]) {
      const raw = apiMode === 'responses'
        ? { status: 'completed', output: [{ id: 'rs', type: 'reasoning', content: [{ type: 'reasoning_text', text: 'Think' }] }, outputMessage('Answer')],
          usage: { input_tokens: 20, output_tokens: 8 } }
        : { choices: [{ index: 0, message: { reasoning_content: 'Think', content: 'Answer' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 20, completion_tokens: 8 } };
      const client = new ApiClient({ ...turnSettings, apiMode }, '', async () => streaming
        ? sse(apiMode === 'responses' ? [{ type: 'response.completed', response: raw }]
          : [{ choices: [{ index: 0, delta: raw.choices![0]!.message, finish_reason: 'stop' }] }, { choices: [], usage: raw.usage }, '[DONE]'])
        : new Response(JSON.stringify(raw), { headers: { 'content-type': 'application/json' } }));
      const reply = await client.respond([], [], new AbortController().signal, () => undefined);
      assert.equal(reply.usage!.reasoning, null); assert.equal(reply.usage!.total, 28);
      assert.ok(reply.items.some(item => item.type === 'reasoning'));
    }
  }
});

test('Responses streams reasoning and Unicode text, retaining encrypted replay state and exact usage', async () => {
  const output = [{ type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'Plan' }], encrypted_content: 'opaque' }, outputMessage('Hello 🌍')];
  const deltas: ModelDelta[] = [];
  const client = new ApiClient(turnSettings, 'test-key', async (url, init) => {
    assert.equal(String(url), 'https://example.test/v1/responses');
    assert.equal((init!.headers as Record<string, string>).Authorization, 'Bearer test-key');
    const body = JSON.parse(init!.body as string);
    assert.equal(body.store, false); assert.equal(body.temperature, undefined); assert.equal(body.reasoning.summary, 'auto');
    assert.deepEqual(body.tools, undefined);
    return sse([
      { type: 'response.reasoning_summary_text.delta', output_index: 0, delta: 'Plan' },
      { type: 'response.output_text.delta', output_index: 1, delta: 'Hello 🌍' },
      ...output.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item })),
      { type: 'response.completed', response: { status: 'completed', output, usage: { input_tokens: 30, output_tokens: 12, total_tokens: 42,
        input_tokens_details: { cached_tokens: 10 }, output_tokens_details: { reasoning_tokens: 5 } } } }
    ], 1);
  });
  const reply = await client.respond([], [], new AbortController().signal, delta => deltas.push(delta));
  assert.deepEqual(reply.items, output); assert.deepEqual(deltas.filter(d => d.kind !== 'tool' && !d.done).map(d => d.text), ['Plan', 'Hello 🌍']);
  assert.ok(deltas.some(d => d.kind === 'reasoning' && d.done));
  assert.deepEqual(reply.usage, { input: 30, output: 12, reasoning: 5, cached: 10, total: 42 });
});

test('Chat Completions assembles fragmented tool calls and retains exposed reasoning metadata', async () => {
  const client = new ApiClient({ ...turnSettings, apiMode: 'chatCompletions' }, '', async () => sse([
    { choices: [{ index: 0, delta: { reasoning_content: 'Consider ', content: 'I will ', tool_calls: [{ index: 0, id: 'call_123', function: { name: 'lookup', arguments: '{"q":' } }] } }] },
    { choices: [{ index: 0, delta: { reasoning_content: 'lookup.', content: 'look.', tool_calls: [{ index: 0, function: { arguments: '"hi"}' } }] }, finish_reason: 'tool_calls' }] },
    { choices: [], usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28, completion_tokens_details: { reasoning_tokens: 3 } } }, '[DONE]'
  ]));
  const reply = await client.respond([], [], new AbortController().signal, () => undefined);
  const call = reply.items.find(item => item.type === 'function_call')!;
  assert.equal(call.arguments, '{"q":"hi"}'); assert.equal(call.call_id, 'call_123');
  const messages = toChatMessages([...reply.items, { type: 'function_call_output', call_id: call.call_id, output: 'result' }], 'system');
  assert.equal(messages[1]!.reasoning_content, 'Consider lookup.');
  assert.equal(messages[1]!.content, 'I will look.'); assert.equal(messages[2]!.role, 'tool'); assert.equal(reply.usage?.total, 28);
  assert.equal(reply.usage?.reasoning, 3);
});

test('Multiple Chat tool results map back to one assistant envelope', () => {
  const items = [{ type: 'message', role: 'assistant', content: [] },
    { type: 'function_call', call_id: '1', name: 'a', arguments: '{}' }, { type: 'function_call', call_id: '2', name: 'b', arguments: '{}' },
    { type: 'function_call_output', call_id: '1', output: 'one' }, { type: 'function_call_output', call_id: '2', output: 'two' }];
  const messages = toChatMessages(items, ''); assert.equal(messages.length, 3); assert.equal(messages[0]!.tool_calls.length, 2);
  assert.deepEqual(messages.slice(1).map(m => m.tool_call_id), ['1', '2']);
});

test('Chat tool images follow the tool messages as one user message', () => {
  const items = [{ type: 'message', role: 'assistant', content: [] },
    { type: 'function_call', call_id: '1', name: 'a', arguments: '{}' }, { type: 'function_call', call_id: '2', name: 'b', arguments: '{}' },
    { type: 'function_call_output', call_id: '1', output: [{ type: 'input_text', text: 'shot' }, { type: 'input_image', image_url: png, detail: 'auto' }] },
    { type: 'function_call_output', call_id: '2', output: [{ type: 'input_image', image_url: png }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'next' }] }];
  const messages = toChatMessages(items, '');

  // Tool messages stay contiguous and text-only; images arrive in the next message.
  assert.deepEqual(messages.map(m => m.role), ['assistant', 'tool', 'tool', 'user', 'user']);
  assert.match(messages[1]!.content, /^shot\n\[1 image attached/);
  assert.equal(typeof messages[2]!.content, 'string');
  const images = messages[3]!.content.filter((p: { type: string }) => p.type === 'image_url');
  assert.equal(images.length, 2); assert.equal(images[0].image_url.url, png);
  assert.equal(messages[4]!.content[0].text, 'next');

  // Images from the final tool messages are still sent when nothing follows them.
  assert.equal(toChatMessages(items.slice(0, 4), '').at(-1)!.role, 'user');
});

test('Images and MCP function descriptors use the selected API shape, with no built-in tools', () => {
  const input = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'What?' }, { type: 'input_image', image_url: png, detail: 'auto' }] }];
  const tools = [{ name: 'mcp_example', description: 'MCP', parameters: { type: 'object', properties: {} } }];
  const responses = requestBody(turnSettings, input, tools);
  assert.deepEqual(responses.tools.map((tool: { type: string }) => tool.type), ['function']); assert.equal(responses.tools[0].strict, false);
  const chat = requestBody({ ...turnSettings, apiMode: 'chatCompletions', temperature: 0.2 }, input, tools);
  assert.equal(chat.messages[1].content[1].image_url.url, png); assert.equal(chat.tools[0].function.name, 'mcp_example'); assert.equal(chat.temperature, 0.2);
  assert.equal(apiUrl('http://localhost:1234/v1/chat/completions', 'responses'), 'http://localhost:1234/v1/responses');
});

test('Truncated streams, API errors, and incomplete responses do not silently pass', async () => {
  const truncated = new ApiClient(turnSettings, '', async () => sse([{ type: 'response.output_text.delta', output_index: 0, delta: 'partial' }]));
  await assert.rejects(truncated.respond([], [], new AbortController().signal, () => undefined), /before completing/);
  const error = new ApiClient(turnSettings, '', async () => new Response(JSON.stringify({ error: { message: 'bad model' } }), { status: 400 }));
  await assert.rejects(error.respond([], [], new AbortController().signal, () => undefined), /API 400: bad model/);
  const incomplete = new ApiClient(turnSettings, '', async () => sse([{ type: 'response.incomplete', response: { output: [], status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } }]));
  assert.equal((await incomplete.respond([], [], new AbortController().signal, () => undefined)).incomplete, 'max_output_tokens');
});

test('SSE handles CRLF split across chunks, comments, multiline data, and unterminated final data', async () => {
  const bytes = new TextEncoder().encode(': heartbeat\r\ndata: first\r\ndata: second\r\n\r\ndata: last');
  const body = new ReadableStream<Uint8Array>({ start(controller) { for (const byte of bytes) controller.enqueue(Uint8Array.of(byte)); controller.close(); } });
  const events: string[] = []; for await (const event of readSse(body)) events.push(event);
  assert.deepEqual(events, ['first\nsecond', 'last']);
});

test('Both API modes report streamed tool call names and argument fragments for progress', async () => {
  const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'edit', arguments: '{"path":"a"}' };
  const streams = {
    responses: [
      { type: 'response.output_item.added', output_index: 0, item: { ...call, arguments: '' } },
      { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_1', delta: '{"path":' },
      { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_1', delta: '"a"}' },
      { type: 'response.output_item.done', output_index: 0, item: call },
      { type: 'response.completed', response: { status: 'completed', output: [call] } }
    ],
    chatCompletions: [
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'ed', arguments: '' } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: 'it', arguments: '{"path":' } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"a"}' } }] }, finish_reason: 'tool_calls' }] }, '[DONE]'
    ]
  };
  for (const apiMode of ['responses', 'chatCompletions'] as const) {
    const deltas: ModelDelta[] = [];
    const client = new ApiClient({ ...turnSettings, apiMode }, '', async () => sse(streams[apiMode]));
    await client.respond([], [], new AbortController().signal, delta => deltas.push(delta));

    // Arguments arrive in fragments under one key, and the full name is known by the last fragment.
    const tools = deltas.flatMap(delta => delta.kind === 'tool' ? [delta] : []);
    assert.equal(tools.map(delta => delta.text).join(''), '{"path":"a"}');
    assert.equal(new Set(tools.map(delta => delta.key)).size, 1);
    assert.equal(tools.filter(delta => delta.name).at(-1)?.name, 'edit');
  }
});
