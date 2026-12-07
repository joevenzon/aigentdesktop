import { randomUUID } from 'node:crypto';
import { PermissionError } from './approvals';
import { NO_REASONING_TEXT, reasoningDisplay } from './reasoning';
import { DEFAULT_MAX_TOOL_RESULT_CHARS, truncateToolResultText } from './tool-results';
import { portableContext } from './profiles';
import { addUsage, ContextItem, errorText, ImageInput, ModelClient, Part, Session, ToolRegistry, Turn, TurnActivity, conversationContext, zeroUsage } from './types';

export function newTurn(text: string, images: ImageInput[]): Turn {
  return { id: randomUUID(), text, images, createdAt: new Date().toISOString(),
    parts: [], context: [], usage: zeroUsage(), status: 'running' };
}

/** Each persisted tool call has an output, even during cancellation or a host crash. */
export async function runAgent(session: Session, turn: Turn, client: ModelClient, registry: ToolRegistry,
  maxIterations: number, signal: AbortSignal, onChange: (checkpoint?: boolean) => void,
  maxToolResultChars = DEFAULT_MAX_TOOL_RESULT_CHARS): Promise<void> {
  try {
    for (let iteration = 0; iteration < maxIterations; iteration++) {
      signal.throwIfAborted();
      const requestStartedAt = Date.now();
      const streamed = new Map<string, { id: string; kind: 'text'; text: string } | Extract<Part, { kind: 'reasoning' }>>();
      const finishReasoning = (key?: string) => {
        for (const [streamKey, part] of streamed) {
          if (part.kind === 'reasoning' && part.endedAt === undefined
            && (key === undefined || streamKey.startsWith(`reasoning:${key}:`))) part.endedAt = Date.now();
        }
      };
      // Adapt older turns for the selected model without changing their persisted provider output.
      const input = turn.modelConfig ? conversationContext({ ...session, turns: session.turns.map(previous => ({ ...previous,
        context: portableContext(previous.context, previous.modelConfig, turn.modelConfig!) })) }) : conversationContext(session);

      // Show the request as waiting until the first output, then count streamed characters.
      const activity: TurnActivity = { kind: 'model', startedAt: requestStartedAt, outputChars: 0, toolChars: 0 };
      turn.activity = activity;
      onChange(false);
      const reply = await client.respond(input, registry.definitions, signal, delta => {
        // Tool call arguments only update progress; the completed reply records the call itself.
        if (delta.kind === 'tool') {
          activity.respondingAt ??= Date.now();
          if (activity.toolKey !== delta.key) { activity.toolKey = delta.key; activity.toolName = undefined; activity.toolChars = 0; }
          if (delta.name) activity.toolName = delta.name;
          activity.toolChars += delta.text.length;
          activity.outputChars += delta.text.length;
          onChange(false);
          return;
        }

        if (delta.done) { finishReasoning(delta.key); onChange(false); return; }
        if (!delta.text) return;
        activity.respondingAt ??= Date.now();
        activity.outputChars += delta.text.length;
        activity.toolKey = activity.toolName = undefined;
        turn.assistantCreatedAt ??= new Date().toISOString();
        const key = `${delta.kind}:${delta.key}${delta.kind === 'reasoning' ? `:${delta.reasoningSource ?? 'raw'}` : ''}`;
        let part = streamed.get(key);
        if (delta.kind === 'text' || !part) finishReasoning();
        if (!part) {
          part = delta.kind === 'reasoning' ? { id: randomUUID(), kind: 'reasoning', text: '', startedAt: Date.now() }
            : { id: randomUUID(), kind: 'text', text: '' };
          streamed.set(key, part); turn.parts.push(part);
        }
        if (part.kind === 'reasoning') part.reasoningSource = delta.reasoningSource ?? 'raw';
        part.text += delta.text;
        onChange(false);
      });
      finishReasoning();
      turn.activity = undefined;
      turn.assistantCreatedAt ??= new Date().toISOString();
      const requestEndedAt = Date.now();
      // Replace live fragments with canonical completed items, preserving model output order.
      const liveIds = new Set([...streamed.values()].map(part => part.id));
      turn.parts = turn.parts.filter(part => !liveIds.has(part.id));
      const completedParts: Part[] = [];
      const consumedReasoning = new Set<string>();
      for (const [index, item] of reply.items.entries()) {
        if (item.type === 'message') {
          const text = (item.content ?? []).map((part: Record<string, string>) => part.text ?? part.refusal ?? '').join('');
          if (text) completedParts.push({ id: streamed.get(`text:${index}`)?.id ?? streamed.get(`text:${item.id}`)?.id
            ?? streamed.get('text:text')?.id ?? randomUUID(), kind: 'text', text });
        } else if (item.type === 'reasoning') {
          const live = ['summary', 'raw'].flatMap(source => [streamed.get(`reasoning:${index}:${source}`),
            streamed.get(`reasoning:${item.id}:${source}`), streamed.get(`reasoning:reasoning:${source}`)])
            .filter((part): part is Extract<Part, { kind: 'reasoning' }> => part?.kind === 'reasoning');
          const display = reasoningDisplay(item);
          const fallback = live.find(part => part.text.trim());
          const source = display?.reasoningSource ?? fallback?.reasoningSource ?? 'unavailable';
          const matching = live.find(part => part.reasoningSource === source);
          const timing = matching ?? fallback;
          completedParts.push({ id: matching?.id ?? randomUUID(), kind: 'reasoning',
            text: display?.text ?? fallback?.text ?? NO_REASONING_TEXT, reasoningSource: source,
            startedAt: timing?.startedAt ?? requestStartedAt, endedAt: timing?.endedAt ?? requestEndedAt });
          live.forEach(part => consumedReasoning.add(part.id));
        }
      }
      // Some compatible servers stream plaintext but omit it from the completed output.
      const streamedOnly = [...streamed.values()].filter(part => part.kind === 'reasoning'
        && !consumedReasoning.has(part.id) && part.text.trim());
      turn.parts.push(...streamedOnly, ...completedParts);
      turn.lastUsage = reply.usage;
      if (reply.usage) turn.usage = addUsage(turn.usage, reply.usage);
      const calls = reply.items.filter(item => item.type === 'function_call');
      const outputs: ContextItem[] = calls.map(call => ({ type: 'function_call_output', call_id: call.call_id,
        output: 'Tool execution was interrupted before a result was recorded.' }));
      // Reserve outputs synchronously. Checkpoints are always valid for replay.
      turn.context.push(...reply.items, ...outputs);
      const toolParts = calls.map(call => {
        const part: Part & { kind: 'tool' } = { id: randomUUID(), kind: 'tool', name: call.name,
          arguments: call.arguments, status: 'queued' };
        turn.parts.push(part);
        return part;
      });
      onChange();
      if (reply.incomplete) {
        toolParts.forEach(part => { part.status = 'cancelled'; part.result = 'Not executed because the model response was incomplete.'; });
        throw new Error(reply.incomplete);
      }
      for (let i = 0; i < calls.length; i++) {
        const call = calls[i]!;
        const part = toolParts[i]!;
        const output = outputs[i]!;
        if (signal.aborted) { part.status = 'cancelled'; part.result = 'permission_cancelled: Cancelled before execution.'; output.output = part.result; continue; }
        const finishWaiting = () => {
          if (part.waitingStartedAt !== undefined) {
            part.waitingMs = (part.waitingMs ?? 0) + Date.now() - part.waitingStartedAt;
            part.waitingStartedAt = undefined;
          }
        };
        try {
          const args = JSON.parse(call.arguments);
          if (!args || Array.isArray(args) || typeof args !== 'object') throw new Error('Tool arguments must be a JSON object.');
          const result = await registry.call(call.name, args, signal, {
            waiting: waiting => {
              if (waiting) { part.status = 'awaiting_approval'; part.waitingStartedAt = Date.now(); }
              else { finishWaiting(); part.status = 'queued'; }
              onChange();
            },
            dispatched: () => { finishWaiting(); part.status = 'running'; part.startedAt = Date.now(); onChange(); },
            decision: history => { part.permission = history; onChange(); },
            reviewing: progress => {
              turn.activity = progress && { kind: 'review', toolName: call.name,
                startedAt: turn.activity?.kind === 'review' ? turn.activity.startedAt : Date.now(), ...progress };
              onChange(false);
            }
          });
          part.result = (result.summary ? `${result.summary}\n\n` : '') + truncateToolResultText(result.text, maxToolResultChars);
          part.images = result.images;
          part.status = signal.aborted || result.outcome === 'permission_cancelled' ? 'cancelled' : result.isError ? 'error' : 'done';
          output.output = result.images.length ? [
            { type: 'input_text', text: part.result || 'Tool returned images.' },
            ...result.images.map(image => ({ type: 'input_image', image_url: image.dataUrl, detail: 'auto' }))
          ] : part.result;
        } catch (error) {
          part.status = signal.aborted ? 'cancelled' : error instanceof PermissionError
            ? error.outcome === 'permission_denied' ? 'denied' : error.outcome === 'permission_rejected' ? 'rejected' : 'cancelled' : 'error';
          const label = error instanceof PermissionError ? error.outcome : signal.aborted ? 'permission_cancelled' : 'Tool error';
          part.result = truncateToolResultText(`${label}: ${errorText(error)}`, maxToolResultChars);
          output.output = part.result;
        } finally {
          finishWaiting();
          turn.activity = undefined;
          part.endedAt = Date.now();
        }
        onChange();
      }
      signal.throwIfAborted();
      if (!calls.length) { turn.status = 'complete'; onChange(); return; }
    }
    throw new Error(`Stopped after ${maxIterations} model requests. Increase the iteration limit or send a follow-up to continue.`);
  } catch (error) {
    turn.activity = undefined;
    turn.assistantCreatedAt ??= new Date().toISOString();
    for (const part of turn.parts) {
      if (part.kind === 'reasoning' && part.startedAt !== undefined && part.endedAt === undefined) part.endedAt = Date.now();
    }
    turn.status = signal.aborted ? 'stopped' : 'error';
    turn.parts.push({ id: randomUUID(), kind: 'error', text: signal.aborted ? 'Generation stopped.' : errorText(error) });
    onChange();
  }
}
