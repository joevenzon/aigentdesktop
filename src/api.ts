import { readSse } from './sse';
import { ContextItem, JsonRecord, ModelClient, ModelDelta, ModelProfile, ModelReply, ToolDefinition, TurnSettings, Usage } from './types';

export function apiUrl(base: string, mode: ModelProfile['apiMode']): string {
  const url = new URL(base);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Endpoint must be an HTTP(S) URL without embedded credentials.');
  }
  url.pathname = url.pathname.replace(/\/(responses|chat\/completions)\/?$/, '').replace(/\/$/, '')
    + (mode === 'responses' ? '/responses' : '/chat/completions');
  return url.toString();
}
export function normalizeUsage(raw: JsonRecord | undefined): Usage | undefined {
  if (!raw) return undefined;
  const input = raw.input_tokens ?? raw.prompt_tokens ?? 0;
  const output = raw.output_tokens ?? raw.completion_tokens ?? 0;
  return { input, output, total: raw.total_tokens ?? input + output,
    cached: raw.input_tokens_details?.cached_tokens ?? raw.prompt_tokens_details?.cached_tokens ?? 0,
    reasoning: raw.output_tokens_details?.reasoning_tokens ?? raw.completion_tokens_details?.reasoning_tokens ?? null };
}
/**
 * Converts Responses-style context items into Chat Completions messages.
 * Chat Completions tool messages accept text only, so images returned by tools are
 * moved into one user message placed after the run of tool messages they came from.
 * Tool messages must directly follow the assistant message that requested them, which
 * is why the images wait until that run ends instead of being inserted between them.
 */
export function toChatMessages(input: ContextItem[], systemPrompt: string): JsonRecord[] {
  const messages: JsonRecord[] = systemPrompt ? [{ role: 'system', content: systemPrompt }] : [];
  let assistant: JsonRecord | undefined;
  let pendingImages: JsonRecord[] = [];

  // Emits the images collected from the preceding tool messages as a user message.
  const flushImages = () => {
    if (!pendingImages.length) return;
    messages.push({ role: 'user', content: [
      { type: 'text', text: 'Images returned by the tool calls above, in order:' }, ...pendingImages] });
    pendingImages = [];
  };

  for (const item of input) {
    if (item.type !== 'function_call_output') flushImages();

    if (item.type === 'message') {
      const content = (item.content ?? []).map((part: JsonRecord) => {
        if (part.type === 'input_image') return { type: 'image_url', image_url: { url: part.image_url, detail: part.detail ?? 'auto' } };
        if (part.type === 'refusal') return { type: 'text', text: part.refusal };
        return { type: 'text', text: part.text ?? '' };
      });
      assistant = item.role === 'assistant' ? {
        role: 'assistant', content: content.map((p: JsonRecord) => p.text).join(''), ...(item._chat ?? {})
      } : undefined;
      messages.push(assistant ?? { role: item.role, content });
    } else if (item.type === 'function_call') {
      if (!assistant) { assistant = { role: 'assistant', content: null }; messages.push(assistant); }
      (assistant.tool_calls ??= []).push({ id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments } });
    } else if (item.type === 'function_call_output') {
      // Keep the text in the tool message and queue each image for the follow-up user message.
      let output: string;
      if (typeof item.output === 'string') {
        output = item.output;
      } else {
        const text: string[] = [];
        let imageCount = 0;
        for (const part of item.output as JsonRecord[]) {
          if (part.type === 'input_image') {
            imageCount++;
            pendingImages.push({ type: 'image_url', image_url: { url: part.image_url, detail: part.detail ?? 'auto' } });
          } else if (part.type === 'input_text') {
            text.push(part.text);
          }
        }
        if (imageCount) text.push(`[${imageCount} image${imageCount === 1 ? '' : 's'} attached in the next user message.]`);
        output = text.join('\n');
      }

      messages.push({ role: 'tool', tool_call_id: item.call_id, content: output });
      assistant = undefined;
    }
  }

  flushImages();
  return messages;
}
export function requestBody(settings: TurnSettings, input: ContextItem[], tools: ToolDefinition[]): JsonRecord {
  const common: JsonRecord = { model: settings.model, stream: true };
  if (settings.temperature !== null) common.temperature = settings.temperature;
  if (settings.apiMode === 'responses') {
    return { ...common, store: false, instructions: settings.systemPrompt || undefined,
      input: input.filter(item => item.type !== 'reasoning' || item.id)
        .map(({ _chat, ...item }) => item),
      include: ['reasoning.encrypted_content'],
      ...(tools.length ? { tools: tools.map(tool => ({ type: 'function', ...tool, strict: false })) } : {}),
      ...(settings.reasoningEffort !== 'off' ? { reasoning: { effort: settings.reasoningEffort,
        ...(settings.reasoningSummary ? { summary: 'auto' } : {}) } } : {}) };
  }
  return { ...common, messages: toChatMessages(input, settings.systemPrompt), stream_options: { include_usage: true },
    ...(tools.length ? { tools: tools.map(tool => ({ type: 'function', function: tool })) } : {}),
    ...(settings.reasoningEffort !== 'off' ? { reasoning_effort: settings.reasoningEffort } : {}) };
}

export class ApiClient implements ModelClient {
  constructor(private settings: TurnSettings, private apiKey: string, private fetcher: typeof fetch = fetch) {}

  async respond(input: ContextItem[], tools: ToolDefinition[], signal: AbortSignal,
    onDelta: (delta: ModelDelta) => void): Promise<ModelReply> {
    const timeout = AbortSignal.timeout(this.settings.requestTimeoutSeconds * 1000);
    const response = await this.fetcher(apiUrl(this.settings.endpointUrl, this.settings.apiMode), {
      method: 'POST', signal: AbortSignal.any([signal, timeout]),
      headers: { 'Content-Type': 'application/json', ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}) },
      body: JSON.stringify(requestBody(this.settings, input, tools))
    });
    if (!response.ok) {
      const body = await response.text();
      let message = body.slice(0, 2000);
      try { const parsed = JSON.parse(body); message = parsed.error?.message ?? message; } catch { /* plain-text error */ }
      throw new Error(`API ${response.status}: ${message}`);
    }
    if (!response.body) throw new Error('API returned an empty body.');
    // Accept nonstreaming JSON from compatible servers even when stream was requested.
    if (response.headers.get('content-type')?.includes('application/json')) {
      const raw = await response.json() as JsonRecord;
      if (raw.error) throw new Error(raw.error.message ?? 'API error');
      if (this.settings.apiMode === 'responses') {
        if (!Array.isArray(raw.output)) throw new Error('Endpoint did not return a Responses API response.');
        return { items: raw.output, usage: normalizeUsage(raw.usage), incomplete: raw.status === 'incomplete' ? raw.incomplete_details?.reason ?? 'Incomplete response' : undefined };
      }
      const choice = raw.choices?.[0];
      if (!choice?.message) throw new Error('Endpoint did not return a Chat Completions response.');
      return chatReply(choice.message, raw.usage, choice.finish_reason);
    }
    return this.settings.apiMode === 'responses'
      ? this.responsesStream(response.body, onDelta)
      : this.chatStream(response.body, onDelta);
  }

  private async responsesStream(body: ReadableStream<Uint8Array>, onDelta: (d: ModelDelta) => void): Promise<ModelReply> {
    const items = new Map<number | string, ContextItem>();
    let completed: JsonRecord | undefined;
    for await (const data of readSse(body)) {
      if (data === '[DONE]') break;
      const event = JSON.parse(data) as JsonRecord;
      if (event.type === 'error' || event.type === 'response.failed' || event.error) {
        throw new Error(event.error?.message ?? event.response?.error?.message ?? event.message ?? 'API response failed.');
      }
      if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') {
        onDelta({ kind: 'text', text: event.delta, key: String(event.output_index ?? event.item_id) });
      } else if (event.type === 'response.reasoning_summary_text.delta' || event.type === 'response.reasoning_text.delta') {
        onDelta({ kind: 'reasoning', text: event.delta, key: String(event.output_index ?? event.item_id),
          reasoningSource: event.type === 'response.reasoning_summary_text.delta' ? 'summary' : 'raw' });
      } else if (event.type === 'response.output_item.added' && event.item?.type === 'function_call') {
        onDelta({ kind: 'tool', text: '', key: String(event.output_index ?? event.item.id), name: event.item.name });
      } else if (event.type === 'response.function_call_arguments.delta') {
        onDelta({ kind: 'tool', text: event.delta ?? '', key: String(event.output_index ?? event.item_id) });
      } else if (event.type === 'response.output_item.done') {
        if (event.item.type === 'reasoning') onDelta({ kind: 'reasoning', text: '',
          key: String(event.output_index ?? event.item.id), done: true });
        items.set(event.output_index ?? event.item.id, event.item);
      } else if (event.type === 'response.completed' || event.type === 'response.incomplete') {
        completed = event.response;
      }
    }
    if (!completed) throw new Error('The API stream ended before completing the response. Partial text was not added to model context.');
    return { items: completed.output ?? [...items.entries()].sort(([a], [b]) =>
      typeof a === 'number' && typeof b === 'number' ? a - b : 0).map(([, item]) => item),
      usage: normalizeUsage(completed.usage),
      incomplete: completed.status === 'incomplete' ? completed.incomplete_details?.reason ?? 'Incomplete response' : undefined };
  }

  private async chatStream(body: ReadableStream<Uint8Array>, onDelta: (d: ModelDelta) => void): Promise<ModelReply> {
    const message: JsonRecord = { content: '' };
    const calls = new Map<number, JsonRecord>();
    let usage: JsonRecord | undefined;
    let finish: string | undefined;
    for await (const data of readSse(body)) {
      if (data === '[DONE]') break;
      const event = JSON.parse(data) as JsonRecord;
      if (event.error) throw new Error(event.error.message ?? 'API error');
      if (event.usage) usage = event.usage;
      const choice = event.choices?.find((c: JsonRecord) => c.index === 0) ?? event.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finish = choice.finish_reason;
      const delta = choice.delta ?? {};
      for (const field of ['reasoning_content', 'reasoning']) {
        if (typeof delta[field] === 'string') {
          message[field] = (message[field] ?? '') + delta[field];
          onDelta({ kind: 'reasoning', text: delta[field], key: 'reasoning', reasoningSource: 'raw' });
        }
      }
      if (delta.content) { message.content += delta.content; onDelta({ kind: 'text', text: delta.content, key: 'text' }); }
      if (delta.refusal) { message.refusal = (message.refusal ?? '') + delta.refusal; onDelta({ kind: 'text', text: delta.refusal, key: 'refusal' }); }
      if (delta.tool_calls?.length || choice.finish_reason) onDelta({ kind: 'reasoning', text: '', key: 'reasoning', done: true });
      if (delta.reasoning_details) message.reasoning_details = [...(message.reasoning_details ?? []), ...delta.reasoning_details];
      for (const call of delta.tool_calls ?? []) {
        const current = calls.get(call.index) ?? { id: '', function: { name: '', arguments: '' } };
        if (call.id) current.id += call.id;
        if (call.function?.name) current.function.name += call.function.name;
        if (call.function?.arguments) current.function.arguments += call.function.arguments;
        calls.set(call.index, current);
        onDelta({ kind: 'tool', text: call.function?.arguments ?? '', key: String(call.index), name: current.function.name || undefined });
      }
    }
    if (!finish) throw new Error('The API stream ended before completing the response.');
    message.tool_calls = [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
    return chatReply(message, usage, finish);
  }
}

function chatReply(message: JsonRecord, usage: JsonRecord | undefined, finish: string): ModelReply {
  const reasoning = message.reasoning_content || message.reasoning;
  const items: ContextItem[] = [];
  if (reasoning) items.push({ type: 'reasoning', summary: [], content: [{ type: 'reasoning_text', text: reasoning }] });
  const metadata = Object.fromEntries(['reasoning_content', 'reasoning', 'reasoning_details']
    .filter(key => message[key] !== undefined).map(key => [key, message[key]]));
  // Keep one assistant envelope even for tool-only replies to preserve provider reasoning metadata.
  items.push({ type: 'message', role: 'assistant', content: [
    ...(message.content ? [{ type: 'output_text', text: message.content, annotations: [] }] : []),
    ...(message.refusal ? [{ type: 'refusal', refusal: message.refusal }] : [])
  ], ...(Object.keys(metadata).length ? { _chat: metadata } : {}) });
  for (const call of message.tool_calls ?? []) {
    if (!call.id || !call.function?.name) throw new Error('Provider returned an invalid tool call.');
    items.push({ type: 'function_call', call_id: call.id, name: call.function.name, arguments: call.function.arguments || '{}' });
  }
  return { items, usage: normalizeUsage(usage),
    incomplete: ['length', 'content_filter'].includes(finish) ? `Response stopped: ${finish}` : undefined };
}
