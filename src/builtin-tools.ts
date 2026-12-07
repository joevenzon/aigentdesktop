import { CallObserver, PermissionError, ToolAuthorizer } from './approvals';
import { BashAvailability } from './bash';
import { requestHash } from './permissions';
import { compileToolSchema } from './schema';
import { ShellSessions } from './shell';
import { snapshotArguments } from './tools';
import { JsonRecord, ToolDefinition, ToolRegistry, ToolResult } from './types';

export const BASH_DEFINITION: ToolDefinition = {
  name: 'bash',
  description: 'Execute Bash source in this chat\'s persistent shell on the local machine (headless; there is no terminal window). '
    + 'The shell starts in the workspace folder. '
    + 'cd, exports, functions and other shell state persist between calls and turns. Output combines stdout and stderr. '
    + 'Stdin is empty, so interactive programs cannot receive input. '
    + 'Commands run in the foreground to completion; a timeout or Stop ends the processes the command started. '
    + 'Shell startup files and inherited environment apply; Reset shell discards shell state.',
  parameters: { type: 'object', properties: {
    command: { type: 'string', minLength: 1, description: 'Bash source to execute in this chat\'s persistent shell.' },
    timeout_ms: { type: 'integer', minimum: 1, maximum: 3600000, description: 'Execution timeout; omitted uses the configured tool timeout.' }
  }, required: ['command'], additionalProperties: false }
};

/** Advertises the host's Bash catalog and dispatches validated immutable Bash requests. */
export class BuiltinToolRegistry implements ToolRegistry {
  readonly definitions: ToolDefinition[];
  private validate = compileToolSchema(BASH_DEFINITION.parameters, 'Bash');

  get catalog() {
    return this.definitions.map(tool => ({ name: tool.name, label: tool.name,
      group: 'Built-in tools', description: tool.description }));
  }

  constructor(private terminals: ShellSessions, private chatId: string, private title: string,
    private timeoutMs: number, private availability: () => BashAvailability, private authorizer: ToolAuthorizer) {
    this.definitions = availability().source ? [BASH_DEFINITION] : [];
  }

  /** Acquires the chat slot before approval and rechecks source and capability at both launch boundaries. */
  async call(name: string, args: JsonRecord, signal: AbortSignal, observer?: CallObserver): Promise<ToolResult> {
    signal.throwIfAborted();
    if (name !== BASH_DEFINITION.name || !this.definitions.length) throw new Error(`Unknown or unavailable built-in tool: ${name}`);
    const snapshot = snapshotArguments(args);
    this.validate(snapshot);
    if (!snapshot.command.trim() || snapshot.command.includes('\0')) throw new Error('Bash command must contain non-whitespace source and no NUL characters.');
    const source = this.availability().source;
    if (!source) throw new PermissionError('permission_denied', this.availability().status);
    const checkSource = () => {
      if (this.availability().source?.fingerprint !== source.fingerprint) {
        throw new PermissionError('permission_cancelled', 'Bash source, configuration, or workspace changed. Start a new turn.');
      }
    };
    const lease = await this.terminals.acquire(this.chatId, this.title, source, signal, checkSource);
    try {
      lease.check();
      const authorization = await this.authorizer.authorize({
        source: { kind: 'builtin', id: 'bash', context: lease.context },
        serverId: '@builtin', toolName: 'bash', serverFingerprint: source.fingerprint,
        schemaFingerprint: requestHash(BASH_DEFINITION.parameters), arguments: snapshot,
        description: BASH_DEFINITION.description, inputSchema: BASH_DEFINITION.parameters
      }, lease.signal, observer);
      return await lease.execute(snapshot.command, snapshot.timeout_ms ?? this.timeoutMs, authorization, observer);
    } finally { lease.release(); }
  }
}
