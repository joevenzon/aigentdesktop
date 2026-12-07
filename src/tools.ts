import { canonicalJson } from './permissions';
import { CallObserver, PermissionError } from './approvals';
import { JsonRecord, ToolDefinition, ToolOption, ToolRegistry, ToolResult } from './types';

/** Validates and copies a turn's allowlist; omission retains the default of all available tools. */
export function validateToolSelection(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 10000
    || value.some(name => typeof name !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(name))) {
    throw new Error('Tool selection must be an array of tool names.');
  }

  return [...new Set(value)];
}

/** Restricts model catalogs and dispatch to this turn's selection, cancelling calls switched off in flight. */
export class SelectedToolRegistry implements ToolRegistry {
  private enabled?: Set<string>;
  private calls = new Map<AbortController, string>();

  constructor(private registry: ToolRegistry, selection?: string[]) {
    this.setSelection(selection);
  }

  get definitions(): ToolDefinition[] {
    return this.registry.definitions.filter(tool => !this.enabled || this.enabled.has(tool.name));
  }

  get catalog(): ToolOption[] { return this.registry.catalog ?? []; }

  /** Applies the allowlist immediately and aborts pending or running calls that it excludes. */
  setSelection(selection?: string[]): void {
    const names = validateToolSelection(selection);
    this.enabled = names === undefined ? undefined : new Set(names);

    for (const [controller, name] of this.calls) {
      if (this.enabled && !this.enabled.has(name)) {
        controller.abort(new PermissionError('permission_cancelled', 'Tool switched off for this turn.'));
      }
    }
  }

  /** Rejects unselected and unknown calls before they can reach approval or execution. */
  async call(name: string, args: JsonRecord, signal: AbortSignal, observer?: CallObserver): Promise<ToolResult> {
    signal.throwIfAborted();
    if (!this.definitions.some(tool => tool.name === name)) {
      throw new PermissionError('permission_denied', `Tool is unavailable or switched off for this turn: ${name}`);
    }

    const controller = new AbortController();
    this.calls.set(controller, name);
    try {
      return await this.registry.call(name, args, AbortSignal.any([signal, controller.signal]), observer);
    } catch (error) {
      if (controller.signal.aborted) throw controller.signal.reason;
      throw error;
    } finally { this.calls.delete(controller); }
  }
}

/** Captures bounded JSON arguments so policy, approval, and dispatch see identical data. */
export function snapshotArguments(args: JsonRecord): JsonRecord {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments must be a JSON object.');
  const snapshot = JSON.parse(canonicalJson(args)) as JsonRecord;
  const freeze = (value: unknown): void => {
    if (value && typeof value === 'object') {
      Object.values(value).forEach(freeze);
      Object.freeze(value);
    }
  };
  freeze(snapshot);
  return snapshot;
}

/** Routes each model-facing name to its owner and rejects ambiguous catalogs. */
export class CompositeToolRegistry implements ToolRegistry {
  readonly definitions: ToolDefinition[] = [];
  readonly catalog: ToolOption[] = [];
  private routes = new Map<string, ToolRegistry>();

  constructor(registries: ToolRegistry[]) {
    for (const registry of registries) {
      this.catalog.push(...(registry.catalog ?? registry.definitions.map(tool => ({
        name: tool.name, label: tool.name, group: 'Tools', description: tool.description
      }))));

      for (const definition of registry.definitions) {
        if (this.routes.has(definition.name)) throw new Error(`Duplicate tool name: ${definition.name}`);
        this.routes.set(definition.name, registry);
        this.definitions.push(definition);
      }
    }
  }

  /** Dispatches through the registry that supplied the definition. */
  call(name: string, args: JsonRecord, signal: AbortSignal, observer?: CallObserver): Promise<ToolResult> {
    const registry = this.routes.get(name);
    if (!registry) return Promise.reject(new Error(`Unknown tool: ${name}`));
    return registry.call(name, args, signal, observer);
  }
}
