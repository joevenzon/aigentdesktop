import { randomUUID } from 'node:crypto';
import { basename, resolve } from 'node:path';
import { CallObserver, PermissionError, ToolAuthorizer } from '../approvals';
import { requestHash } from '../permissions';
import { snapshotArguments } from '../tools';
import { JsonRecord, ToolDefinition, ToolOption, ToolRegistry, ToolResult } from '../types';
import { FileSystem, type FileMutationObserver } from './filesystem';
import { Ripgrep } from './ripgrep';
import { schemas } from './schemas';
import { editTool } from './tools/edit';
import { findTool } from './tools/find';
import { grepTool } from './tools/grep';
import { lsTool } from './tools/ls';
import { readTool } from './tools/read';
import { writeTool } from './tools/write';

export const FILE_TOOL_DEFINITIONS: ToolDefinition[] = [
  { name: 'read', description: 'Read a UTF-8 text file by line, or return a supported image. Paths are relative to the workspace folder unless absolute.', parameters: { type: 'object', properties: {
    path: { type: 'string', minLength: 1, description: 'Absolute path or path relative to the workspace folder.' },
    offset: { type: 'integer', minimum: 1, default: 1, description: 'First text line to read (1-based).' },
    limit: { type: 'integer', minimum: 1, default: 2000, description: 'Maximum text lines; a 51,200-byte ceiling also applies.' }
  }, required: ['path'], additionalProperties: false } },
  { name: 'edit', description: 'Apply exact, unique, nonoverlapping text replacements to a file atomically. All old text is matched against the original file.', parameters: { type: 'object', properties: {
    path: { type: 'string', minLength: 1 }, edits: { type: 'array', minItems: 1, items: { type: 'object', properties: {
      oldText: { type: 'string', minLength: 1 }, newText: { type: 'string' }
    }, required: ['oldText', 'newText'], additionalProperties: false } }
  }, required: ['path', 'edits'], additionalProperties: false } },
  { name: 'write', description: 'Create or replace a UTF-8 text file atomically. Creates missing parent folders as needed.', parameters: { type: 'object', properties: {
    path: { type: 'string', minLength: 1 }, content: { type: 'string', description: 'Complete UTF-8 content to write.' }
  }, required: ['path', 'content'], additionalProperties: false } },
  { name: 'grep', description: 'Search workspace text files with ripgrep. Honors .gitignore, skips binary files and .git metadata, and limits results.', parameters: { type: 'object', properties: {
    pattern: { type: 'string', description: 'Ripgrep regular expression, or a fixed string when literal is true.' }, path: { type: 'string', minLength: 1 },
    glob: { type: 'string', minLength: 1 }, ignoreCase: { type: 'boolean', default: false }, literal: { type: 'boolean', default: false },
    context: { type: 'integer', minimum: 0, maximum: 1000, default: 0 }, limit: { type: 'integer', minimum: 1, default: 100 }
  }, required: ['pattern'], additionalProperties: false } },
  { name: 'find', description: 'List regular files matching a glob under a workspace folder, in deterministic path order.', parameters: { type: 'object', properties: {
    pattern: { type: 'string', minLength: 1, description: 'Glob; without / matches filenames at any depth.' }, path: { type: 'string', minLength: 1 },
    limit: { type: 'integer', minimum: 1, default: 1000 }
  }, required: ['pattern'], additionalProperties: false } },
  { name: 'ls', description: 'List immediate entries in a workspace folder.', parameters: { type: 'object', properties: {
    path: { type: 'string', minLength: 1 }, limit: { type: 'integer', minimum: 1, default: 500 }
  }, additionalProperties: false } }
];

/** Provides workspace-confined file tools with the same approval checks as other built-ins. */
export class FileToolRegistry implements ToolRegistry {
  readonly definitions = FILE_TOOL_DEFINITIONS;
  readonly catalog: ToolOption[] = FILE_TOOL_DEFINITIONS.map(tool => ({ name: tool.name, label: tool.name,
    group: 'Built-in tools', description: tool.description }));
  private files?: Promise<FileSystem>;
  private readonly fingerprint: string;
  private readonly controllers = new Set<AbortController>();
  private readonly pending = new Set<Promise<ToolResult>>();
  private closed = false;

  /**
   * Creates file tools confined to `workspaceFolder`. `ripgrepPath` is the bundled ripgrep executable;
   * when it is undefined, grep runs `rg` from PATH.
   */
  constructor(private workspaceFolder: string, private authorizer: ToolAuthorizer, private timeoutMs = 180_000,
    private changes?: FileMutationObserver, private ripgrepPath?: string) {
    this.fingerprint = requestHash({ id: 'files', workspaceFolder: resolve(workspaceFolder) });
  }

  /** Validates, authorizes, and executes one file operation beneath the selected workspace root. */
  call(name: string, args: JsonRecord, signal: AbortSignal, observer?: CallObserver): Promise<ToolResult> {
    if (this.closed) return Promise.reject(new PermissionError('permission_cancelled', 'File tools were closed.'));

    // Keep approvals and running operations owned by the turn until cleanup completes.
    const controller = new AbortController();
    this.controllers.add(controller);
    const pending = this.execute(name, args, AbortSignal.any([signal, controller.signal]), observer).finally(() => {
      this.controllers.delete(controller);
      this.pending.delete(pending);
    });
    this.pending.add(pending);
    return pending;
  }

  /** Executes approved arguments with a dispatch timeout and releases any search subprocess. */
  private async execute(name: string, args: JsonRecord, signal: AbortSignal, observer?: CallObserver): Promise<ToolResult> {
    signal.throwIfAborted();
    const definition = this.definitions.find(tool => tool.name === name);
    if (!definition) throw new Error(`Unknown built-in file tool: ${name}`);
    const snapshot = snapshotArguments(args);
    const input = schemas[name as keyof typeof schemas].parse(snapshot);
    const authorization = await this.authorizer.authorize({ source: { kind: 'builtin', id: 'files',
      context: { workspaceFolder: this.workspaceFolder, confined: true } },
      serverId: '@builtin', toolName: name, serverFingerprint: this.fingerprint,
      schemaFingerprint: requestHash(definition.parameters), arguments: snapshot,
      description: definition.description, inputSchema: definition.parameters }, signal, observer);

    // Approval waits do not consume execution time. The bounded signal also stops ripgrep.
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new Error(`File tool execution timed out after ${this.timeoutMs} ms.`)), this.timeoutMs);
    signal = AbortSignal.any([signal, timeout.signal]);
    let ripgrep: Ripgrep | undefined;
    try {
      const files = await (this.files ??= FileSystem.create(this.workspaceFolder, false, this.changes));
      const ripgrepPath = this.ripgrepPath ?? 'rg';
      observer?.dispatched?.();
      authorization.check();
      signal.throwIfAborted();

      // Adapt file results to the same text/image shape used by the agent and API replay.
      let text: string;
      let images: ToolResult['images'] = [];
      if (name === 'read') {
        const result = await readTool(files, input as Parameters<typeof readTool>[1], signal);
        const image = result.content.find(part => part.type === 'image');
        if (image?.type === 'image') images = [{ id: randomUUID(), name: basename(String(input.path)),
          dataUrl: `data:${image.mimeType};base64,${image.data}` }];
        text = result.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
      } else if (name === 'edit') text = await editTool(files, input as Parameters<typeof editTool>[1], signal);
      else if (name === 'write') text = await writeTool(files, input as Parameters<typeof writeTool>[1], signal);
      else if (name === 'grep') {
        ripgrep = new Ripgrep(ripgrepPath);
        text = await grepTool(files, ripgrep, input as Parameters<typeof grepTool>[2], signal);
      } else if (name === 'find') text = await findTool(files, input as Parameters<typeof findTool>[1], signal);
      else text = await lsTool(files, input as Parameters<typeof lsTool>[1], signal);
      return { text, images, isError: false };
    } catch (error) {
      if (timeout.signal.aborted) throw timeout.signal.reason;
      throw error;
    } finally {
      clearTimeout(timer);
      await ripgrep?.close();
    }
  }

  /** Cancels owned calls and waits for subprocesses and atomic writes to release their resources. */
  async close(): Promise<void> {
    this.closed = true;
    for (const controller of this.controllers) controller.abort(new PermissionError('permission_cancelled', 'File tools were closed.'));
    await Promise.allSettled(this.pending);
    if (this.files) await this.files.then(files => files.drain()).catch(() => undefined);
  }
}
