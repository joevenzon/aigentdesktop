import type { CallObserver, LocalOutcome } from './approvals';
import type { Permission, PermissionMode, RuleTrace } from './permissions';
import type { ToolReview } from './reviewer';

export type JsonRecord = Record<string, any>;
// Wire items retain provider fields (including encrypted reasoning) for replay.
export type ContextItem = JsonRecord & { type: string };
export interface ImageInput { id: string; name: string; dataUrl: string }
export interface Usage {
  input: number; output: number; reasoning: number | null; cached: number; total: number;
}
export const zeroUsage = (): Usage => ({ input: 0, output: 0, reasoning: 0, cached: 0, total: 0 });
export function addUsage(a: Usage, b: Usage): Usage {
  return { input: a.input + b.input, output: a.output + b.output,
    reasoning: a.reasoning == null || b.reasoning == null ? null : a.reasoning + b.reasoning,
    cached: a.cached + b.cached, total: a.total + b.total };
}
export type ReasoningSource = 'summary' | 'raw' | 'unavailable';
export interface PartTiming { startedAt?: number; endedAt?: number }
export type Part =
  | { id: string; kind: 'text' | 'error'; text: string }
  | (PartTiming & { id: string; kind: 'reasoning'; text: string; reasoningSource?: ReasoningSource })
  | (PartTiming & { id: string; kind: 'tool'; name: string; arguments: string; result?: string;
      images?: ImageInput[]; status: 'queued' | 'awaiting_approval' | 'running' | 'done' | 'error' | 'cancelled' | 'denied' | 'rejected';
      waitingStartedAt?: number; waitingMs?: number;
      permission?: { method: string; trace: RuleTrace[]; review?: ToolReview } });
/** Streaming progress of a model or reviewer reply; `respondingAt` is set when the first output arrives. */
export interface StreamProgress { respondingAt?: number; outputChars: number }
/**
 * Describes what a running turn is currently waiting on, so the chat can show more than a generic
 * working indicator. `model` covers one main model request, including tool calls being streamed;
 * `review` covers one auto-approval reviewer request. Absent while tools execute or the turn is idle.
 */
export type TurnActivity =
  | (StreamProgress & { kind: 'model'; startedAt: number; toolKey?: string; toolName?: string; toolChars: number })
  | (StreamProgress & { kind: 'review'; startedAt: number; toolName: string });
export interface Turn {
  id: string; text: string; images: ImageInput[]; createdAt: string; assistantCreatedAt?: string;
  enabledTools?: string[]; availableTools?: ToolOption[];
  modelConfig?: TurnModelConfig;
  parts: Part[]; context: ContextItem[]; usage: Usage; lastUsage?: Usage;
  status: 'running' | 'complete' | 'stopped' | 'error';
  activity?: TurnActivity;
}
/** Captures a workspace instruction file so a chat can replay the same project guidance. */
export interface WorkspaceInstructions { path: string; text: string }
export interface Session {
  version: 1; id: string; title: string; createdAt: string; updatedAt: string;
  turns: Turn[]; forkedFrom?: { sessionId: string; turnId: string };
  workspaceInstructions?: WorkspaceInstructions;
  /** Main workspace folder the chat was started in; absent for empty windows and older chats. */
  workspace?: string;
  fileChangesWorkspace?: string;
  modelProfileId?: string;
  reasoningEfforts?: Record<string, string>;
}

/** Stores a named API configuration and the reasoning choices offered by its composer selector. */
export interface ModelProfile {
  id: string; name: string; endpointUrl: string; apiMode: 'responses' | 'chatCompletions'; model: string;
  credentialId: string; supportedReasoningEfforts: string[]; reasoningEffort: string;
  temperature: number | null; maxContextTokens: number | null; reasoningSummary: boolean;
}

/** Records the routing and effort used for a turn without saving credentials in chat history. */
export interface TurnModelConfig {
  profileId: string; profileName: string; credentialId: string; endpointUrl: string;
  apiMode: ModelProfile['apiMode']; model: string; reasoningEffort: string;
}
export interface McpServerConfig {
  id: string; enabled?: boolean; transport: 'stdio' | 'http' | 'sse';
  command?: string; args?: string[]; cwd?: string; env?: Record<string, string>;
  url?: string; headers?: Record<string, string>;
}
export type McpServers = Record<string, Omit<McpServerConfig, 'id' | 'transport'> & { type?: 'stdio' | 'http' | 'sse' }>;
/** Color theme for the app's windows: follow the operating system, or force light or dark. */
export type Theme = 'system' | 'light' | 'dark';
export const THEMES: readonly Theme[] = ['system', 'light', 'dark'];
export interface Settings {
  modelProfiles: ModelProfile[]; defaultProfileId: string;
  theme: Theme;
  expandDetails: boolean; collapseDetailsOnComplete: boolean; showOtherWorkspaceChats: boolean;
  maxIterations: number; requestTimeoutSeconds: number; maxToolResultChars: number;
  systemPrompt: string; mcpServers: McpServers;
  permission: Permission; permissionMode: PermissionMode;
  reviewerModel: string; reviewerEndpointUrl: string;
  reviewerApiMode: 'inherit' | ModelProfile['apiMode']; reviewerTimeoutSeconds: number;
}

/**
 * Settings for one turn of one chat: the shared settings plus the request fields of the chat's
 * model profile, with the chat's chosen reasoning effort. Built by `settingsForChat`.
 */
export type TurnSettings = Settings & Pick<ModelProfile, 'endpointUrl' | 'apiMode' | 'model' | 'temperature'
  | 'maxContextTokens' | 'reasoningEffort' | 'reasoningSummary'>;
export interface ToolDefinition {
  name: string; description: string; parameters: JsonRecord;
}
/** Describes a selectable tool without exposing provider schemas or connection credentials. */
export interface ToolOption {
  name: string; label: string; group: string; description: string;
}
export interface ToolResult {
  text: string; images: ImageInput[]; isError: boolean; outcome?: LocalOutcome;
  /** Host-owned completion metadata is retained in addition to the bounded output text. */
  summary?: string;
}
export interface ToolRegistry {
  definitions: ToolDefinition[];
  catalog?: ToolOption[];
  call(name: string, args: JsonRecord, signal: AbortSignal, observer?: CallObserver): Promise<ToolResult>;
}
/** Streamed model output. Tool deltas carry partial call arguments and, once known, the tool name. */
export type ModelDelta = { kind: 'text' | 'reasoning'; text: string; key: string; reasoningSource?: ReasoningSource; done?: boolean }
  | { kind: 'tool'; text: string; key: string; name?: string };
export interface ModelReply { items: ContextItem[]; usage?: Usage; incomplete?: string }
export interface ModelClient {
  respond(input: ContextItem[], tools: ToolDefinition[], signal: AbortSignal,
    onDelta: (delta: ModelDelta) => void): Promise<ModelReply>;
}
export function userItem(turn: Pick<Turn, 'text' | 'images'>): ContextItem {
  return { type: 'message', role: 'user', content: [
    ...(turn.text ? [{ type: 'input_text', text: turn.text }] : []),
    ...turn.images.map(image => ({ type: 'input_image', image_url: image.dataUrl, detail: 'auto' }))
  ] };
}
export function sessionUsage(session: Session): Usage {
  return session.turns.reduce((usage, turn) => addUsage(usage, turn.usage), zeroUsage());
}
/** Builds model history with the chat's saved workspace guidance before its user turns. */
export function conversationContext(session: Session): ContextItem[] {
  const instructions = session.workspaceInstructions;
  const prefix = instructions ? [userItem({
    text: `Workspace instructions (${instructions.path}):\n\n${instructions.text}`, images: []
  })] : [];

  return [...prefix, ...session.turns.flatMap(turn => [userItem(turn), ...turn.context])];
}
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
