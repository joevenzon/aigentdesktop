import { createHash } from 'node:crypto';

export type Action = 'allow' | 'ask' | 'deny';
export type PermissionMode = 'normal' | 'auto' | 'always';
export type Predicate = { glob: string } | { equals: string | number | boolean | null };
export type ToolPolicy = Action | {
  default: Action;
  rules: Array<{ arguments: Record<string, Predicate>; action: Action }>;
};
export type Permission = Action | Record<string, ToolPolicy>;
export interface PolicyLayer { source: string; value: unknown }
export interface RuleTrace { source: string; selector?: string; rule?: number; action: Action }
export interface Evaluation { action: Action; trace: RuleTrace[] }

// Bound both configuration work and request work. Patterns are never regular expressions.
const MAX_POLICY_CHARS = 262144;
const MAX_INPUT_CHARS = 1048576;
const MAX_PATTERN_CHARS = 512;
const unsafeKeys = new Set(['__proto__', 'prototype', 'constructor']);
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const action = (value: unknown): value is Action => ['allow', 'ask', 'deny'].includes(value as Action);

function fail(location: string, message: string): never {
  throw new Error(`${location}: ${message}`);
}

/** Decode once, reject ambiguous array syntax later, and never follow prototypes. */
export function pointerParts(pointer: string): string[] {
  if (!pointer.startsWith('/') || /~(?![01])/u.test(pointer)) {
    throw new Error('Expected a JSON Pointer beginning with / and valid ~0/~1 escapes.');
  }
  const parts = pointer.slice(1).split('/').map(part => part.replace(/~1/g, '/').replace(/~0/g, '~'));
  if (parts.some(part => unsafeKeys.has(part))) throw new Error('Unsafe property traversal.');
  return parts;
}

export function resolvePointer(value: unknown, pointer: string): unknown {
  for (const key of pointerParts(pointer)) {
    if ((!object(value) && !Array.isArray(value)) || !Object.hasOwn(value, key)) return undefined;
    if (Array.isArray(value) && !/^(0|[1-9][0-9]*)$/u.test(key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

/** Linear-space wildcard matching with a bounded pattern/input product. Slash is ordinary text. */
export function wildcard(pattern: string, input: string, budget = { remaining: 2000000 }): boolean {
  if (pattern.length > MAX_PATTERN_CHARS || input.length > MAX_INPUT_CHARS) throw new Error('Wildcard input exceeds limits.');
  // Greedy star matching avoids a regex engine and exponential backtracking.
  let p = 0, i = 0, star = -1, retry = 0;
  while (i < input.length) {
    if (--budget.remaining < 0) throw new Error('Permission matching exceeds the work limit; tool execution is disabled for this request.');
    if (pattern[p] === '?' || (p < pattern.length && pattern[p] === input[i])) { p++; i++; }
    else if (pattern[p] === '*') { star = p++; retry = i; }
    else if (star >= 0) { p = star + 1; i = ++retry; }
    else return false;
  }
  while (pattern[p] === '*') p++;
  return p === pattern.length;
}

export function validatePermission(raw: unknown, source = 'aigent.permission'): Permission {
  let serialized: string | undefined;
  try { serialized = JSON.stringify(raw); } catch { fail(source, 'Policy must be JSON.'); }
  if (!serialized || serialized.length > MAX_POLICY_CHARS) fail(source, 'Policy is missing or exceeds 256 KiB.');
  if (action(raw)) return raw;
  if (!object(raw)) fail(source, 'Expected allow, ask, deny, or an ordered selector map.');
  const entries = Object.entries(raw);
  if (entries.length > 256) fail(source, 'Use at most 256 selectors.');
  for (const [selector, policy] of entries) {
    const location = `${source}[${JSON.stringify(selector)}]`;
    const slash = selector.indexOf('/');
    if (selector.length > MAX_PATTERN_CHARS || (selector !== '*' && (slash <= 0 || slash === selector.length - 1))) {
      fail(location, 'Use * or server/tool selectors.');
    }
    if (action(policy)) continue;
    if (!object(policy) || Object.keys(policy).some(key => !['default', 'rules'].includes(key))
      || !action(policy.default) || !Array.isArray(policy.rules) || policy.rules.length > 256) {
      fail(location, 'Expected a default action and up to 256 rules, without unknown fields.');
    }
    for (const [index, rule] of policy.rules.entries()) {
      const at = `${location}.rules[${index}]`;
      if (!object(rule) || Object.keys(rule).some(key => !['arguments', 'action'].includes(key))
        || !action(rule.action) || !object(rule.arguments) || !Object.keys(rule.arguments).length
        || Object.keys(rule.arguments).length > 32) fail(at, 'Expected an action and 1–32 argument predicates.');
      for (const [pointer, predicate] of Object.entries(rule.arguments)) {
        try { pointerParts(pointer); } catch (error) { fail(`${at}.arguments[${JSON.stringify(pointer)}]`, (error as Error).message); }
        if (pointer.length > 1024 || !object(predicate) || Object.keys(predicate).length !== 1) fail(at, 'Invalid predicate.');
        if (Object.hasOwn(predicate, 'glob')) {
          if (typeof predicate.glob !== 'string' || predicate.glob.length > MAX_PATTERN_CHARS) fail(at, 'glob must be a string of at most 512 characters.');
        } else if (!Object.hasOwn(predicate, 'equals') || (predicate.equals !== null
          && !['string', 'number', 'boolean'].includes(typeof predicate.equals))
          || (typeof predicate.equals === 'number' && !Number.isFinite(predicate.equals))) fail(at, 'equals must be a JSON scalar.');
      }
    }
  }
  return structuredClone(raw) as Permission;
}

function evaluateLayer(policy: Permission, source: string, server: string, tool: string, args: unknown,
  budget: { remaining: number }): RuleTrace | undefined {
  if (typeof policy === 'string') return { source, action: policy };
  let selected: ToolPolicy | undefined, selector: string | undefined;
  for (const [pattern, value] of Object.entries(policy)) {
    const slash = pattern.indexOf('/');
    if (pattern === '*' || (wildcard(pattern.slice(0, slash), server, budget) && wildcard(pattern.slice(slash + 1), tool, budget))) {
      selected = value;
      selector = pattern;
    }
  }
  if (!selected) return undefined;
  if (typeof selected === 'string') return { source, selector, action: selected };
  const trace: RuleTrace = { source, selector, action: selected.default };
  selected.rules.forEach((rule, index) => {
    if (Object.entries(rule.arguments).every(([pointer, predicate]) => {
      const value = resolvePointer(args, pointer);
      return 'glob' in predicate ? typeof value === 'string' && wildcard(predicate.glob, value, budget) : value === predicate.equals;
    })) { trace.action = rule.action; trace.rule = index; }
  });
  return trace;
}

/** Each scope is evaluated independently; repository configuration can only restrict. */
export class PermissionEngine {
  private layers: Array<{ source: string; policy: Permission }>;
  constructor(layers: PolicyLayer[]) {
    this.layers = (layers.length ? layers : [{ source: 'User', value: 'ask' }])
      .map(layer => ({ source: layer.source, policy: validatePermission(layer.value, layer.source) }));
  }

  /** Conservative startup optimization. An unknown future tool must also be denied. */
  deniesAllTools(server: string): boolean {
    return this.layers.some(layer => {
      if (typeof layer.policy === 'string') return layer.policy === 'deny';
      let denied = false;
      for (const [selector, policy] of Object.entries(layer.policy)) {
        const slash = selector.indexOf('/');
        if (selector !== '*' && !wildcard(selector.slice(0, slash), server)) continue;
        const unconditionalDeny = policy === 'deny'
          || (typeof policy !== 'string' && policy.default === 'deny' && policy.rules.every(rule => rule.action === 'deny'));
        if (!unconditionalDeny) denied = false;
        else if (selector === '*' || selector.slice(slash + 1) === '*') denied = true;
      }
      return denied;
    });
  }

  evaluate(server: string, tool: string, args: unknown): Evaluation {
    const budget = { remaining: 4000000 };
    const trace = this.layers.flatMap((layer, index) => {
      const match = evaluateLayer(layer.policy, layer.source, server, tool, args, budget);
      return match ? [match] : index === 0 ? [{ source: layer.source, action: 'ask' as const }] : [];
    });
    const rank = { allow: 0, ask: 1, deny: 2 };
    return { action: trace.reduce<Action>((result, entry) => rank[entry.action] > rank[result] ? entry.action : result, 'allow'), trace };
  }
}

/** Canonical request JSON preserves types and array order, with explicit depth/size limits. */
export function canonicalJson(value: unknown): string {
  let nodes = 0;
  function visit(item: unknown, depth: number): unknown {
    if (++nodes > 100000 || depth > 64) throw new Error('JSON exceeds request complexity limits.');
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return item;
    if (typeof item === 'number' && Number.isFinite(item)) return item;
    if (Array.isArray(item)) return item.map(child => visit(child, depth + 1));
    if (object(item)) return Object.fromEntries(Object.keys(item).sort().map(key => [key, visit(item[key], depth + 1)]));
    throw new Error('Expected JSON values without undefined or nonfinite numbers.');
  }
  const result = JSON.stringify(visit(value, 0));
  if (result.length > MAX_INPUT_CHARS) throw new Error('JSON exceeds 1 MiB.');
  return result;
}

export function requestHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

/** Fingerprints of policy layers retain selector insertion order (unlike request hashes). */
export function policyRevision(layers: PolicyLayer[]): string {
  return createHash('sha256').update(JSON.stringify(layers)).digest('hex');
}
