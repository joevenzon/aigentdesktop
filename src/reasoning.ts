import { ContextItem, ReasoningSource, Turn } from './types';

export const NO_REASONING_TEXT = 'The provider did not return readable reasoning text or a summary.';
const LEGACY_PLACEHOLDER = 'The model used reasoning but did not expose a summary.';

function textParts(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.map(part => typeof part === 'string' ? part
    : part && typeof part.text === 'string' ? part.text : '').filter(text => text.trim()).join('\n');
}

/** Read only explicit plaintext fields. Encrypted reasoning is retained for replay, never displayed. */
export function reasoningDisplay(item: ContextItem): { text: string; reasoningSource: ReasoningSource } | undefined {
  const summary = textParts(item.summary);
  if (summary.trim()) return { text: summary, reasoningSource: 'summary' };
  for (const value of [item.content, item.reasoning_content, item.reasoning, item.text]) {
    const text = textParts(value);
    if (text.trim()) return { text, reasoningSource: 'raw' };
  }
  return undefined;
}

/** Recover previously hidden reasoning using the API context already saved with a chat. */
export function restoreReasoningParts(turn: Turn): void {
  const items = turn.context.filter(item => item.type === 'reasoning');
  let index = 0;
  for (const part of turn.parts) {
    if (part.kind !== 'reasoning') continue;
    const item = items[index++];
    if (part.text !== LEGACY_PLACEHOLDER && part.text !== NO_REASONING_TEXT) continue;
    const display = item && reasoningDisplay(item);
    part.text = display?.text ?? NO_REASONING_TEXT;
    part.reasoningSource = display?.reasoningSource ?? 'unavailable';
  }
}
