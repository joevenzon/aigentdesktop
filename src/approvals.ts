import { randomUUID } from 'node:crypto';
import { Evaluation, PermissionEngine, PermissionMode, requestHash } from './permissions';
import { JsonRecord, McpServerConfig, StreamProgress } from './types';
import { parseAssessment, ToolReview, ToolReviewer } from './reviewer';

export type LocalOutcome = 'permission_denied' | 'permission_rejected' | 'permission_cancelled';
export class PermissionError extends Error {
  constructor(public outcome: LocalOutcome, message: string) { super(message); }
}
export type ApprovalDecision = 'once' | 'chat' | 'reject' | 'continue' | 'stop';
type Reply = ApprovalDecision | 'changed' | 'cancelled';
export interface AuthorizationState {
  revision: string;
  workspace: string;
  workspaceFolder?: string;
  engine: PermissionEngine;
  servers: Map<string, string>;
  builtins?: Map<string, string>;
}
export interface ShellExecutionContext {
  shellPath: string; shellType: 'bash' | 'git-bash'; host: string;
  initialDirectory: string; currentDirectory?: string;
  generation: string; startupRequired: boolean; persistent: true;
}
export interface FileToolContext { workspaceFolder: string; confined: true }
export interface ToolRequest {
  source?: { kind: 'mcp' } | { kind: 'builtin'; id: 'bash'; context: ShellExecutionContext }
    | { kind: 'builtin'; id: 'files'; context: FileToolContext };
  serverId: string;
  toolName: string;
  serverFingerprint: string;
  schemaFingerprint: string;
  arguments: JsonRecord;
  description?: string;
  inputSchema?: JsonRecord;
}
export interface CallObserver {
  waiting?: (waiting: boolean) => void;
  dispatched?: () => void;
  decision?: (history: { method: string; trace: Evaluation['trace']; review?: ToolReview }) => void;
  /** Reports auto-approval reviewer progress while it assesses the call, then `undefined` once it finishes. */
  reviewing?: (progress: StreamProgress | undefined) => void;
}
export interface Authorization {
  /** Called again synchronously immediately before the transport request. */
  check(): void;
}
export interface ToolAuthorizer {
  acceptServer(server: McpServerConfig, signal: AbortSignal): Promise<void>;
  checkServer(server: McpServerConfig): void;
  authorize(request: ToolRequest, signal: AbortSignal, observer?: CallObserver): Promise<Authorization>;
}
export interface ApprovalCard {
  source?: ToolRequest['source'];
  id: string;
  chatId: string;
  turnId: string;
  kind: 'tool' | 'repeat' | 'server';
  serverId: string;
  toolName?: string;
  arguments: JsonRecord;
  trace?: Evaluation['trace'];
  review?: ToolReview;
  scope: string;
  createdAt: number;
}
interface Pending { card: ApprovalCard; finish(reply: Reply): void }

/** Built-in file tools that only inspect the confined workspace and never modify it. */
const READ_ONLY_FILE_TOOLS = new Set(['read', 'grep', 'find', 'ls']);

/**
 * Reports whether a request may skip approval as read-only use under the default `ask` policy.
 * Only workspace-confined built-in file tools qualify; MCP tools never do because their behavior
 * cannot be verified. An `ask` from a specific selector (anything other than a bare action or `*`)
 * still prompts, so users can opt individual read-only tools back into approval.
 */
function readOnlyByDefault(request: ToolRequest, evaluation: Evaluation): boolean {
  if (request.source?.kind !== 'builtin' || request.source.id !== 'files' || !request.source.context.confined) return false;
  if (!READ_ONLY_FILE_TOOLS.has(request.toolName)) return false;
  return evaluation.action === 'ask'
    && evaluation.trace.every(entry => entry.action !== 'ask' || entry.selector === undefined || entry.selector === '*');
}

/** Only unresolved configuration is hashed. Resolved credentials never reach approval UI. */
export function serverFingerprint(server: McpServerConfig, workspace: string): string {
  return requestHash({ server, workspace });
}

/** Default displays redact common secret keys; deliberate inspection still shows request arguments. */
export function redactArguments(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactArguments);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .map(([key, child]) => [key, /password|secret|token|authorization|api[-_]?key|cookie|private[-_]?key/i.test(key) ? '[redacted]' : redactArguments(child)]));
  return value;
}

export function serverDisplay(server: McpServerConfig, workspace: string): JsonRecord {
  const references = [...JSON.stringify(server).matchAll(/\$\{(?:secret|env):([^}]+)\}/g)].map(match => match[1]);
  // Never echo headers/env values or URL query credentials into startup cards.
  let endpoint: string | undefined;
  if (server.url) {
    const url = new URL(server.url);
    endpoint = `${url.origin}${url.pathname}${url.search ? '?[redacted]' : ''}`;
  }
  let redactNext = false;
  const args = (server.args ?? []).map(arg => {
    if (redactNext) { redactNext = false; return '[redacted]'; }
    if (/^--?[^=]*(?:password|secret|token|api[-_]?key|authorization)/i.test(arg)) {
      if (arg.includes('=')) return `${arg.slice(0, arg.indexOf('='))}=[redacted]`;
      redactNext = true;
    }
    return arg;
  });
  return {
    command: server.command ?? null, arguments: args, cwd: server.cwd ?? workspace,
    endpoint: endpoint ?? null, credentialReferences: references,
    environmentNames: Object.keys(server.env ?? {}), headerNames: Object.keys(server.headers ?? {})
  };
}

/** Host lifetime service. No pending request or temporary capability is serialized into a chat. */
export class ApprovalManager {
  private pending = new Map<string, Pending>();
  private grants = new Map<string, { chatId: string; serverId: string; toolName: string; arguments: JsonRecord }>();
  private modes = new Map<string, PermissionMode>();
  private accepted = new Set<string>();
  private repeats = new Map<string, { key: string; count: number }>();
  private epoch = 0;
  private chatEpochs = new Map<string, number>();
  private reviews = new Map<AbortController, string>();

  constructor(private state: () => AuthorizationState,
    private publish: (cards: ApprovalCard[]) => void,
    private stopTurn: (chatId: string, turnId: string) => void,
    accepted: string[] = [],
    private persistAcceptance: (fingerprints: string[]) => Promise<void> = async () => undefined) {
    accepted.forEach(fingerprint => this.accepted.add(fingerprint));
  }

  get cards(): ApprovalCard[] { return [...this.pending.values()].map(pending => pending.card); }
  mode(chatId: string, defaultMode: PermissionMode): PermissionMode { return this.modes.get(chatId) ?? defaultMode; }

  setMode(chatId: string, mode: PermissionMode): void {
    this.modes.set(chatId, mode);
    this.invalidateChat(chatId);
  }

  /** Re-evaluate one chat without disturbing another chat's approvals or reviewer. */
  private invalidateChat(chatId: string): void {
    this.chatEpochs.set(chatId, (this.chatEpochs.get(chatId) ?? 0) + 1);
    for (const [controller, chat] of this.reviews) if (chat === chatId) controller.abort('changed');
    for (const pending of [...this.pending.values()]) if (pending.card.chatId === chatId) pending.finish('changed');
  }

  private revision(chatId: string): string { return `${this.epoch}:${this.chatEpochs.get(chatId) ?? 0}`; }

  /** Policy, root, credentials, or launch changes invalidate every old capability. */
  invalidate(clearGrants = true): void {
    this.epoch++;
    for (const controller of this.reviews.keys()) controller.abort('changed');
    if (clearGrants) this.grants.clear();
    for (const pending of [...this.pending.values()]) pending.finish('changed');
  }

  closeChat(chatId: string): void {
    // Cancel this chat first: a generic invalidation would otherwise wake it to ask again.
    for (const pending of [...this.pending.values()]) if (pending.card.chatId === chatId) pending.finish('cancelled');
    for (const [controller, chat] of this.reviews) if (chat === chatId) controller.abort(new PermissionError('permission_cancelled', 'Chat was closed.'));
    this.revoke(chatId);
    this.modes.delete(chatId);
    for (const [key] of this.repeats) if (key.startsWith(`${chatId}\0`)) this.repeats.delete(key);
  }

  revoke(chatId: string): void {
    for (const [key, grant] of this.grants) if (grant.chatId === chatId) this.grants.delete(key);
    this.invalidateChat(chatId);
  }

  listGrants(chatId: string): Array<{ serverId: string; toolName: string; arguments: JsonRecord }> {
    return [...this.grants.values()].filter(grant => grant.chatId === chatId);
  }

  dispose(): void {
    for (const controller of this.reviews.keys()) controller.abort(new PermissionError('permission_cancelled', 'Approval service was stopped.'));
    for (const pending of [...this.pending.values()]) pending.finish('cancelled');
    this.grants.clear();
    this.modes.clear();
  }

  /** Resolves a card for its chat; tool identity, arguments, and grant scope stay host-owned. */
  reply(chatId: string, id: unknown, decision: unknown): boolean {
    if (typeof id !== 'string' || typeof decision !== 'string') return false;
    const pending = this.pending.get(id);
    if (!pending || pending.card.chatId !== chatId) return false;
    const valid = pending.card.kind === 'tool' ? ['once', 'chat', 'reject']
      : pending.card.kind === 'repeat' ? ['continue', 'stop'] : ['once', 'reject'];
    if (!valid.includes(decision)) return false;
    pending.finish(decision as ApprovalDecision);
    return true;
  }

  async acceptConfigurations(servers: McpServerConfig[]): Promise<void> {
    const state = this.state();
    servers.forEach(server => this.accepted.add(serverFingerprint(server, state.workspace)));
    await this.persistAcceptance([...this.accepted]);
  }

  forTurn(chatId: string, turnId: string, defaultMode: () => PermissionMode, reviewer?: ToolReviewer): ToolAuthorizer {
    const initialWorkspace = this.state().workspace;
    // A new turn resets repeat detection while preserving exact grants from earlier turns.
    const repeatScope = `${chatId}\0${turnId}`;
    this.repeats.set(repeatScope, { key: '', count: 0 });
    const verify = (serverId: string, fingerprint: string, source?: ToolRequest['source']): AuthorizationState => {
      const state = this.state();
      const builtin = source?.kind === 'builtin';
      if (builtin && serverId !== '@builtin') {
        throw new PermissionError('permission_denied', 'Unknown built-in source.');
      }
      if (state.workspace !== initialWorkspace || (builtin ? state.builtins?.get(source.id) : state.servers.get(serverId)) !== fingerprint) {
        throw new PermissionError('permission_cancelled', 'Workspace or tool source configuration changed. Start a new turn.');
      }
      return state;
    };
    const checkServer = (server: McpServerConfig) => {
      const fingerprint = serverFingerprint(server, initialWorkspace);
      verify(server.id, fingerprint);
      if (!this.accepted.has(fingerprint)) throw new PermissionError('permission_denied', 'Server configuration has not been accepted.');
    };

    return {
      checkServer,
      acceptServer: async (server, signal) => {
        const fingerprint = serverFingerprint(server, initialWorkspace);
        const state = verify(server.id, fingerprint);
        if (state.engine.deniesAllTools(server.id)) {
          throw new PermissionError('permission_denied', 'All tools on this server are denied; startup skipped. Disable the server to prohibit startup independently of tool policy.');
        }
        if (!this.accepted.has(fingerprint)) {
          const epoch = this.revision(chatId);
          const reply = await this.wait({
            chatId, turnId, kind: 'server', serverId: server.id,
            arguments: serverDisplay(server, state.workspaceFolder ?? initialWorkspace),
            scope: 'Accept this server configuration for this workspace. Server startup can execute code or send credentials.'
          }, signal);
          signal.throwIfAborted();
          verify(server.id, fingerprint);
          if (epoch !== this.revision(chatId) || reply === 'changed' || reply === 'cancelled') {
            throw new PermissionError('permission_cancelled', 'Server acceptance was invalidated. Start a new turn.');
          }
          if (reply !== 'once') throw new PermissionError('permission_rejected', 'Server startup was rejected.');
          this.accepted.add(fingerprint);
          await this.persistAcceptance([...this.accepted]);
        }
        checkServer(server);
      },
      authorize: async (request, signal, observer = {}) => {
        if (request.source?.kind === 'builtin' && request.source.id === 'bash' && request.toolName !== 'bash') {
          throw new PermissionError('permission_denied', 'Unknown built-in tool.');
        }
        if (request.source?.kind === 'builtin' && request.source.id === 'files'
          && !['read', 'edit', 'write', 'grep', 'find', 'ls'].includes(request.toolName)) {
          throw new PermissionError('permission_denied', 'Unknown built-in tool.');
        }
        const verifyRequest = () => verify(request.serverId, request.serverFingerprint, request.source);
        const state = verifyRequest();
        if (request.source?.kind !== 'builtin' && !this.accepted.has(request.serverFingerprint)) throw new PermissionError('permission_denied', 'Server configuration has not been accepted.');
        const identity = { server: request.serverId, tool: request.toolName, arguments: request.arguments };
        const key = requestHash(identity);
        const repeat = this.repeats.get(repeatScope)!;
        repeat.count = repeat.key === key ? repeat.count + 1 : 1;
        repeat.key = key;
        while (repeat.count >= 3) {
          verifyRequest();
          observer.waiting?.(true);
          const reply = await this.wait({
            chatId, turnId, kind: 'repeat', serverId: request.serverId,
            toolName: request.toolName, arguments: request.arguments, source: request.source,
            scope: 'Three consecutive identical attempts. Continue once only satisfies the repeat guard.'
          }, signal);
          observer.waiting?.(false);
          if (reply === 'changed') continue;
          if (reply !== 'continue') {
            this.stopTurn(chatId, turnId);
            throw new PermissionError('permission_cancelled', 'Repeated tool calls stopped.');
          }
          repeat.count = 0;
        }

        // Policy changes wake pending waits. Old approvals cannot survive even an allow→ask change.
        while (true) {
          signal.throwIfAborted();
          const current = verifyRequest();
          const evaluation = current.engine.evaluate(request.serverId, request.toolName, request.arguments);
          if (evaluation.action === 'deny') {
            observer.decision?.({ method: 'deny', trace: evaluation.trace });
            throw new PermissionError('permission_denied', 'The effective permission policy denies this request.');
          }
          const epoch = this.revision(chatId);
          const grantKey = requestHash({ chatId, workspace: state.workspace, revision: current.revision, ...request });
          let method = evaluation.action === 'allow' ? 'policy' : readOnlyByDefault(request, evaluation) ? 'read-only'
            : this.grants.has(grantKey) ? 'chat' : this.mode(chatId, defaultMode()) === 'always' ? 'always' : '';
          let review: ToolReview | undefined;
          if (!method && this.mode(chatId, defaultMode()) === 'auto') {
            observer.waiting?.(true);
            observer.reviewing?.({ outputChars: 0 });
            const controller = new AbortController();
            this.reviews.set(controller, chatId);
            const reviewSignal = AbortSignal.any([signal, controller.signal]);
            try {
              if (!reviewer) throw new Error('Configure a reviewer model in Settings to use Auto approval.');
              // Race cancellation even if a provider fails to honor its abort signal.
              const assessment = await new Promise<unknown>((resolve, reject) => {
                const abort = () => reject(reviewSignal.reason);
                reviewSignal.addEventListener('abort', abort, { once: true });
                if (reviewSignal.aborted) abort();
                else Promise.resolve().then(() => reviewer(request, reviewSignal, progress => {
                  if (!reviewSignal.aborted) observer.reviewing?.(progress);
                })).then(resolve, reject)
                  .finally(() => reviewSignal.removeEventListener('abort', abort));
              });
              review = { assessment: parseAssessment(assessment) };
            } catch (error) {
              review = { error: error instanceof Error ? error.message : 'Reviewer unavailable; manual approval is required.' };
            } finally {
              this.reviews.delete(controller);
              observer.reviewing?.(undefined);
              observer.waiting?.(false);
            }
            signal.throwIfAborted();
            if (controller.signal.reason instanceof PermissionError) throw controller.signal.reason;
            const after = verifyRequest();
            if (epoch !== this.revision(chatId) || current.revision !== after.revision) continue;
            observer.decision?.({ method: 'review', trace: evaluation.trace, review });
            if (review.assessment?.risk === 'low') method = 'auto';
          }
          if (!method) {
            observer.waiting?.(true);
            const reply = await this.wait({
              chatId, turnId, kind: 'tool', serverId: request.serverId,
              toolName: request.toolName, arguments: request.arguments, trace: evaluation.trace, review, source: request.source,
              scope: 'Same source/tool, execution context, and exact canonical JSON arguments for this chat; no path or command patterns.'
            }, signal);
            observer.waiting?.(false);
            signal.throwIfAborted();
            const after = verifyRequest();
            if (reply === 'cancelled') throw new PermissionError('permission_cancelled', 'Approval was cancelled.');
            if (epoch !== this.revision(chatId) || current.revision !== after.revision || reply === 'changed') continue;
            if (reply === 'reject') {
              observer.decision?.({ method: 'reject', trace: evaluation.trace, review });
              throw new PermissionError('permission_rejected', 'The user rejected this request.');
            }
            method = reply;
            if (reply === 'chat') this.grants.set(grantKey, {
              chatId, serverId: request.serverId,
              toolName: request.toolName, arguments: request.arguments
            });
          }
          observer.decision?.({ method, trace: evaluation.trace, review });
          return {
            check: () => {
              signal.throwIfAborted();
              const latest = verifyRequest();
              if (latest.engine.evaluate(request.serverId, request.toolName, request.arguments).action === 'deny') {
                throw new PermissionError('permission_denied', 'Policy now denies this request.');
              }
              if (epoch !== this.revision(chatId) || current.revision !== latest.revision) {
                throw new PermissionError('permission_cancelled', 'Authorization changed before dispatch. Request a new decision.');
              }
            }
          };
        }
      }
    };
  }

  private wait(card: Omit<ApprovalCard, 'id' | 'createdAt'>, signal: AbortSignal): Promise<Reply> {
    signal.throwIfAborted();
    return new Promise(resolve => {
      const id = randomUUID();
      const abort = () => finish('cancelled');
      const finish = (reply: Reply) => {
        if (!this.pending.delete(id)) return;
        signal.removeEventListener('abort', abort);
        this.publish(this.cards);
        resolve(reply);
      };
      this.pending.set(id, { card: { ...card, id, createdAt: Date.now() }, finish });
      signal.addEventListener('abort', abort, { once: true });
      this.publish(this.cards);
      if (signal.aborted) finish('cancelled');
    });
  }
}
