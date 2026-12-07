import { ChildProcessWithoutNullStreams, execFile, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { Authorization, CallObserver, PermissionError, ShellExecutionContext } from './approvals';
import { BashSource, bashEnvelope, bashStartup, newBashMarker, sameDirectory, TerminalText, windowsPath } from './bash';
import type { Disposable } from './host';
import type { ShellLease, ShellSessions } from './shell';
import type { ToolResult } from './types';

/** Characters of stderr kept from before startup finishes, to explain a shell that fails to start. */
const ERROR_TAIL_CHARS = 2000;

/** How long to wait for buffered output after the shell process exits before treating the shell as closed. */
const EXIT_DRAIN_MS = 250;

/**
 * How one Bash command ended. `status` is `completed` (the end line arrived), `timeout`, `interrupted`,
 * `closed` (the shell exited or was discarded), `capture_failure`, or `dispatch_failure`.
 * `exitCode` is undefined when the exit status is unknown.
 */
export interface BashOutcome {
  status: string;
  exitCode?: number;
  output: string;
  truncated: boolean;
}

/** Limits of the headless shells. Tests shorten them. */
export interface BashLimits {
  /** Longest wait for the login profile of a new shell. */
  startupMs: number;
  /** How long an interrupted command may take to report its end before its shell is killed. */
  interruptMs: number;
  /** Normalized output kept per call; the rest is read and dropped so the command never blocks. */
  captureChars: number;
}
const DEFAULT_LIMITS: BashLimits = { startupMs: 30000, interruptMs: 2000, captureChars: 1048576 };

/**
 * The output of one command (or of startup) and how it ended. Text before the start marker is dropped
 * (for example output of background jobs); text after it is normalized and kept up to a limit while the
 * rest is drained. The execution completes when its whole end line arrived or when {@link finish} is called.
 */
class Execution {
  readonly done: Promise<void>;
  completed = false;
  /** Why the execution ended early or was interrupted; the first reason given wins. */
  status?: string;
  /** The first field of the end line: the exit status, or the process group at startup. */
  value?: string;
  directory?: string;
  output = '';
  truncated = false;
  private text = new TerminalText();
  private pending = '';
  private resolve!: () => void;

  /** Waits for `startMarker` first when given. A capture of 0 keeps no output. */
  constructor(private startMarker: string | undefined, private endMarker: string, private captureChars: number) {
    this.done = new Promise(resolve => { this.resolve = resolve; });
  }

  /** The end line's value as an exit code, or undefined when there was no end line or it is not a number. */
  get code(): number | undefined {
    return this.value !== undefined && /^\d+$/.test(this.value) ? Number(this.value) : undefined;
  }

  /** Consumes the next stdout text, completing the execution once the full end line has arrived. */
  feed(chunk: string): void {
    if (this.completed) return;
    this.pending += chunk;

    // Skip anything before the start marker, keeping only what could be the start of a split marker.
    if (this.startMarker !== undefined) {
      const start = this.pending.indexOf(`${this.startMarker}\n`);
      if (start < 0) {
        if (this.pending.length > this.startMarker.length) this.pending = this.pending.slice(-this.startMarker.length);
        return;
      }
      this.pending = this.pending.slice(start + this.startMarker.length + 1);
      this.startMarker = undefined;
    }

    // Without the end marker, hold back only a possible marker prefix and capture the rest.
    const end = this.pending.indexOf(`\n${this.endMarker} `);
    if (end < 0) {
      const keep = this.endMarker.length + 2;
      if (this.pending.length > keep) {
        this.append(this.pending.slice(0, -keep));
        this.pending = this.pending.slice(-keep);
      }
      return;
    }

    // Capture up to the marker, then wait until its line is complete.
    this.append(this.pending.slice(0, end));
    this.pending = this.pending.slice(end);
    const lineEnd = this.pending.indexOf('\n', 1);
    if (lineEnd < 0) return;

    // The end line holds a value and the directory, which may contain spaces.
    const fields = this.pending.slice(this.endMarker.length + 2, lineEnd).replace(/\r$/, '');
    const space = fields.indexOf(' ');
    this.value = space < 0 ? fields : fields.slice(0, space);
    const directory = space < 0 ? '' : fields.slice(space + 1);
    this.directory = directory ? windowsPath(directory) : undefined;
    this.pending = '';
    this.append(this.text.finish());
    this.complete();
  }

  /** Ends the execution without an end line, for example because the shell is gone. */
  finish(status: string): void {
    this.status ??= status;
    this.complete();
  }

  private complete(): void {
    if (this.completed) return;
    this.completed = true;
    this.resolve();
  }

  /** Normalizes raw output and keeps it up to the capture limit, noting when anything was dropped. */
  private append(raw: string): void {
    const room = Math.max(0, this.captureChars - this.output.length);
    const normalized = this.text.push(raw, room + 1);
    if (this.captureChars <= 0) return;
    if (normalized.length > room) this.truncated = true;
    this.output += normalized.slice(0, room);
  }
}

/**
 * One headless Bash process on pipes (a non-interactive login shell). Commands are written to stdin as
 * one-line envelopes (see {@link bashEnvelope}); stdout is split at random markers to find each command's
 * output, exit status, and directory. Only one command runs at a time; callers serialize.
 *
 * Interrupting works like Ctrl+C in a terminal: SIGINT goes to the shell's process group, and the shell
 * itself survives through the envelope's INT trap. A shell that does not report the end within the grace
 * period is killed with its whole process group.
 */
export class BashShell {
  /** The shell's directory after the last completed command, or undefined when unknown. */
  directory?: string;
  /** True once the shell has exited or was killed; it cannot run more commands. */
  exited = false;
  private active?: Execution;
  private errors = '';
  private processGroup = 0;
  private processExited = false;

  private constructor(private child: ChildProcessWithoutNullStreams, private source: BashSource, private interruptMs: number) {}

  /**
   * Starts a login shell in the source's initial directory, with no window. `TERM=dumb` asks programs for
   * plain output; the source's environment (`CHERE_INVOKING` for Git Bash) keeps the profile from changing
   * to the home folder. Spawn failures are reported by {@link ready}.
   */
  static start(source: BashSource, interruptMs: number): BashShell {
    const windows = process.platform === 'win32';
    const child = spawn(source.shellPath, source.shellArgs, {
      cwd: source.initialDirectory, env: { ...process.env, ...source.env, TERM: 'dumb' },
      stdio: 'pipe', windowsHide: true, detached: !windows
    });
    const shell = new BashShell(child, source, interruptMs);

    // Stdout feeds the running execution; a split UTF-8 character waits for its next bytes.
    const decoder = new StringDecoder('utf8');
    child.stdout.on('data', (data: Buffer) => shell.active?.feed(decoder.write(data)));
    child.stdout.on('error', () => shell.kill('capture_failure'));
    child.stdout.on('close', () => shell.kill('closed'));

    // Stderr only carries launcher and early startup errors; the startup line merges it into stdout.
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (text: string) => { shell.errors = (shell.errors + text).slice(-ERROR_TAIL_CHARS); });
    child.stderr.on('error', () => undefined);
    child.stdin.on('error', () => shell.kill('dispatch_failure'));

    // Background jobs can hold stdout open after the shell exits, so the exit itself also ends the shell.
    child.on('error', error => {
      shell.errors = `${shell.errors}${error.message}`.slice(-ERROR_TAIL_CHARS);
      shell.kill('closed');
    });
    child.on('exit', () => {
      shell.processExited = true;
      setTimeout(() => shell.kill('closed'), EXIT_DRAIN_MS).unref();
    });
    return shell;
  }

  /**
   * Waits for the login profile to finish and the shell to report its process group and directory.
   * Kills the shell and throws when it exits, does not answer within `timeoutMs`, or `signal` aborts.
   */
  async ready(timeoutMs: number, signal: AbortSignal): Promise<void> {
    const marker = newBashMarker();
    const execution = new Execution(undefined, marker, 0);
    if (!this.begin(execution, bashStartup(marker))) throw new Error(`Bash exited during startup. ${this.errorTail()}`);

    // Bound the wait; cancellation and the timeout both discard the half-started shell.
    const timer = setTimeout(() => this.kill('timeout'), timeoutMs);
    const abort = () => this.kill('interrupted');
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    try { await execution.done; } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    }
    if (this.active === execution) this.active = undefined;
    signal.throwIfAborted();

    // The value is the process group, which interrupting and cleanup both need.
    const group = Number(execution.value);
    if (!Number.isSafeInteger(group) || group <= 0 || this.exited) {
      this.kill('closed');
      throw new Error(execution.status === 'timeout'
        ? `Bash did not become ready within ${Math.round(timeoutMs / 1000)} seconds. Check your Bash startup files. ${this.errorTail()}`
        : `Bash exited during startup. ${this.errorTail()}`);
    }
    this.processGroup = group;
    this.directory = execution.directory;
  }

  /** Describes stderr from startup for an error message; it always says that no requested script was sent. */
  private errorTail(): string {
    const errors = this.errors.trim();
    return errors ? `Output: ${errors} No requested script was sent.` : 'No requested script was sent.';
  }

  /**
   * Runs one command and waits for it to end. The script is written synchronously, so a caller's final
   * checks run immediately before dispatch. The timeout (counted from dispatch) and `signal` interrupt it.
   * Never throws for command failures; a failed write reports `dispatch_failure`.
   */
  async run(command: string, timeoutMs: number, captureChars: number, signal: AbortSignal): Promise<BashOutcome> {
    const start = newBashMarker(), end = newBashMarker();
    const execution = new Execution(start, end, captureChars);
    if (!this.begin(execution, bashEnvelope(command, start, end))) execution.finish('dispatch_failure');

    // Wait for the end; the timeout and Stop interrupt only this execution.
    const timer = setTimeout(() => this.interrupt(execution, 'timeout'), timeoutMs);
    const abort = () => this.interrupt(execution, 'interrupted');
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    try { await execution.done; } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    }

    // The directory is known only from a completed end line.
    if (this.active === execution) this.active = undefined;
    const exitCode = execution.code;
    if (exitCode !== undefined) this.directory = execution.directory;

    // A truncated capture must not end with half of a UTF-16 character.
    let output = execution.output;
    if (execution.truncated && /[\ud800-\udbff]$/.test(output)) output = output.slice(0, -1);
    return { status: execution.status ?? (exitCode !== undefined ? 'completed' : 'closed'), exitCode, output, truncated: execution.truncated };
  }

  /** Makes an execution the active one and writes its script. Returns false (killing the shell) when the write fails. */
  private begin(execution: Execution, script: string): boolean {
    if (this.exited) return false;
    this.active = execution;
    try {
      this.child.stdin.write(script, 'ascii');
      return true;
    } catch {
      this.kill('dispatch_failure');
      return false;
    }
  }

  /**
   * Interrupts a running command like Ctrl+C: SIGINT to the shell's process group, then a grace period for
   * the shell to report the end. A shell that stays busy (for example one that ignores SIGINT) is killed.
   * The first reason given becomes the status. Returns at once; the signal is sent in the background.
   */
  private interrupt(execution: Execution, reason: string): void {
    if (execution.completed || execution.status) return;
    execution.status = reason;
    void (async () => {
      if (!await this.signal('INT')) { this.kill(reason); return; }
      setTimeout(() => { if (!execution.completed) this.kill(reason); }, this.interruptMs).unref();
    })();
  }

  /**
   * Sends a signal to the shell's whole process group: the shell, its commands, and background jobs.
   * Git Bash signals go through the same installation's `usr/bin/bash.exe`, which shares the shell's MSYS
   * runtime. Resolves false when the group is unknown or sending fails.
   */
  private signal(name: 'INT' | 'KILL'): Promise<boolean> {
    if (this.processGroup <= 0) return Promise.resolve(false);
    if (process.platform !== 'win32') {
      try { process.kill(-this.processGroup, `SIG${name}`); return Promise.resolve(true); } catch { return Promise.resolve(false); }
    }
    return new Promise(resolve => execFile(this.signalHelper(), this.signalArgs(name), { windowsHide: true, timeout: 10000 },
      error => resolve(!error)));
  }

  /** The MSYS Bash that delivers signals to Git Bash process groups. */
  private signalHelper(): string { return join(dirname(dirname(this.source.shellPath)), 'usr', 'bin', 'bash.exe'); }
  private signalArgs(name: string): string[] { return ['--norc', '--noprofile', '-c', `kill -${name} -- -${this.processGroup}`]; }

  /**
   * Kills the shell and everything in its process group, and ends the running execution with `status`
   * (unless it already has one). Returns at once and ends the processes in the background, unless `wait`
   * asks to end them before returning (for app shutdown). Safe to call more than once. Processes that left
   * the shell's process group can survive.
   */
  kill(status: string, wait = false): void {
    this.active?.finish(status);
    if (this.exited) return;
    this.exited = true;
    if (wait) this.endProcessesSync(); else void this.endProcesses();
  }

  /** Ends the process group, then the launcher's Windows process tree, then closes the pipes. */
  private async endProcesses(): Promise<void> {
    // SIGKILL to the group reaches command processes, which are not Windows children of the shell.
    await this.signal('KILL');

    // The Git Bash launcher starts the real shell as a Windows child, so its tree includes the shell
    // even before the shell reported its process group.
    if (process.platform === 'win32' && !this.processExited && this.child.pid) {
      await new Promise<void>(resolve => execFile(taskkill(), ['/PID', String(this.child.pid), '/T', '/F'],
        { windowsHide: true, timeout: 10000 }, () => resolve()));
    }
    this.closeChild();
  }

  /** Does what {@link endProcesses} does, blocking until each step finishes. */
  private endProcessesSync(): void {
    if (this.processGroup > 0) {
      if (process.platform !== 'win32') { try { process.kill(-this.processGroup, 'SIGKILL'); } catch { /* Already gone. */ } }
      else spawnSync(this.signalHelper(), this.signalArgs('KILL'), { windowsHide: true, timeout: 5000 });
    }
    if (process.platform === 'win32' && !this.processExited && this.child.pid) {
      spawnSync(taskkill(), ['/PID', String(this.child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
    }
    this.closeChild();
  }

  /** Ends the launcher process and closes all pipes, so background jobs that hold stdout cannot keep it alive. */
  private closeChild(): void {
    try { this.child.kill(); } catch { /* Already gone. */ }
    this.child.stdin.destroy();
    this.child.stdout.destroy();
    this.child.stderr.destroy();
  }
}

/** The Windows tool that ends a process together with its descendants. */
function taskkill(): string {
  return join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
}

/** A chat's shell slot. The generation names one shell lifetime; a discarded record is never reused. */
interface ShellRecord {
  generation: string;
  source: BashSource;
  shell?: BashShell;
  /** Aborts when the record is discarded, cancelling a pending approval or a running command. */
  lifetime: AbortController;
  /** Settles when the last queued lease is released. */
  tail: Promise<void>;
}

/** Waits for `operation`, rejecting as soon as `signal` aborts and removing the listener afterwards. */
async function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/** The error for a decision made for a shell that no longer exists. */
function resetError(): PermissionError {
  return new PermissionError('permission_cancelled', "The chat's Bash shell was reset. Request a new decision.");
}

/**
 * Owns one persistent headless Bash shell per chat for the app's lifetime and serializes each chat's calls.
 * A shell starts lazily on the first authorized call; `cd`, variables, and functions then persist across
 * calls and turns. Each chat record has a generation that changes whenever its shell is lost, so decisions
 * made for one shell never run in another. Nothing here is saved. Call {@link dispose} before the app exits:
 * it kills every shell before returning.
 */
export class BashSessions implements ShellSessions {
  readonly limits: BashLimits;
  private records = new Map<string, ShellRecord>();
  private listeners = new Set<(chatId: string, notice: string) => void>();
  private disposed = false;

  constructor(limits: Partial<BashLimits> = {}) {
    this.limits = { ...DEFAULT_LIMITS, ...limits };
  }

  onDidLoseState(listener: (chatId: string, notice: string) => void): Disposable {
    this.listeners.add(listener);
    return { dispose: () => { this.listeners.delete(listener); } };
  }

  /**
   * Waits for the chat's exclusive slot and returns a lease with the execution context for approval.
   * No shell starts here. A record for a different Bash source is discarded first. A record discarded
   * while this call waited (for example because its shell exited) is skipped for the chat's new record.
   */
  async acquire(chatId: string, _title: string, source: BashSource, signal: AbortSignal, checkSource: () => void): Promise<ShellLease> {
    for (;;) {
      signal.throwIfAborted();
      if (this.disposed) throw new PermissionError('permission_cancelled', 'Bash sessions are closed.');

      // Find or create the chat's record for this source.
      let record = this.records.get(chatId);
      if (record && record.source.fingerprint !== source.fingerprint) {
        this.discard(chatId, record, true);
        record = undefined;
      }
      if (!record) {
        record = { generation: randomUUID(), source, lifetime: new AbortController(), tail: Promise.resolve() };
        this.records.set(chatId, record);
      }

      // Queue behind the previous holder. The gate is installed before waiting, so an aborted wait still
      // passes the slot on in order.
      const owned = record;
      const previous = owned.tail;
      let releaseGate!: () => void;
      const gate = new Promise<void>(resolve => { releaseGate = resolve; });
      owned.tail = previous.then(() => gate);
      try { await abortable(previous, signal); } catch (error) { releaseGate(); throw error; }

      if (!this.disposed && this.records.get(chatId) === owned) return this.lease(chatId, owned, source, signal, checkSource, releaseGate);
      releaseGate();
    }
  }

  /** Builds the lease for a chat's record once the slot is held. */
  private lease(chatId: string, owned: ShellRecord, source: BashSource, callerSignal: AbortSignal,
    checkSource: () => void, releaseGate: () => void): ShellLease {
    const signal = AbortSignal.any([callerSignal, owned.lifetime.signal]);
    let released = false;

    // The host-owned context shown on approval cards and bound into grants.
    const currentDirectory = owned.shell?.directory;
    const context: ShellExecutionContext = Object.freeze({
      shellPath: source.shellPath, shellType: source.shellType, host: source.host,
      initialDirectory: source.initialDirectory, ...(currentDirectory ? { currentDirectory } : {}),
      generation: owned.generation, startupRequired: !owned.shell, persistent: true as const
    });

    // The decision is valid only for this record, this source, and the directory it showed.
    const check = () => {
      signal.throwIfAborted();
      checkSource();
      if (released || this.disposed || this.records.get(chatId) !== owned) throw resetError();
      const actual = owned.shell?.directory;
      const expected = context.currentDirectory ?? context.initialDirectory;
      if (actual && !sameDirectory(expected, actual) || context.currentDirectory && owned.shell && !actual) {
        throw new PermissionError('permission_cancelled', `Bash's current directory changed to ${actual ?? 'an unknown directory'}. Request a new decision.`);
      }
    };
    const release = () => {
      if (released) return;
      released = true;
      releaseGate();
    };
    const execute = (command: string, timeout: number, authorization: Authorization, observer?: CallObserver) =>
      this.execute(chatId, owned, source, command, timeout, signal, () => { authorization.check(); check(); }, observer);
    return { context, signal, check, release, execute };
  }

  /**
   * Runs one authorized command in the chat's shell, starting the shell when needed. `check` re-validates
   * the decision: before a shell starts (startup runs the user's profile) and again immediately before the
   * command is written, with nothing awaited in between.
   */
  private async execute(chatId: string, owned: ShellRecord, source: BashSource, command: string, timeout: number,
    signal: AbortSignal, check: () => void, observer?: CallObserver): Promise<ToolResult> {
    // A new shell runs startup files, so it needs a valid decision first.
    check();
    let shell = owned.shell;
    if (!shell) {
      shell = owned.shell = BashShell.start(source, this.limits.interruptMs);
      try { await shell.ready(this.limits.startupMs, signal); } catch (error) {
        this.discard(chatId, owned, false);
        throw error;
      }
    }

    // Final checks immediately before dispatch; startup files that changed directory invalidate the decision.
    observer?.dispatched?.();
    check();
    const outcome = await shell.run(command, timeout, this.limits.captureChars, signal);

    // A shell that ended or was killed loses its state; the next call starts fresh.
    const discarded = shell.exited;
    if (discarded) this.discard(chatId, owned, false);
    return this.result(outcome, discarded);
  }

  /** Formats an outcome: status metadata in the summary, the command's output as the text. */
  private result(outcome: BashOutcome, discarded: boolean): ToolResult {
    let summary = `Bash status: ${outcome.status}; exit code: ${outcome.exitCode ?? 'unknown'}.`;
    if (outcome.truncated) summary += ` Output capture truncated at ${this.limits.captureChars} characters.`;
    if (discarded) summary += ' The shell was discarded and its state lost; the next call starts a fresh shell.';
    if (outcome.status !== 'completed') summary += ' The command may have had effects; it was not replayed.';
    return { text: outcome.output, summary, images: [], isError: outcome.status !== 'completed' || outcome.exitCode !== 0,
      ...(outcome.status === 'interrupted' ? { outcome: 'permission_cancelled' as const } : {}) };
  }

  reset(chatId: string, reason = 'closed'): boolean {
    const record = this.records.get(chatId);
    return record ? this.discard(chatId, record, true, reason) : false;
  }

  resetAll(): void {
    for (const [chatId, record] of [...this.records]) this.discard(chatId, record, true);
  }

  /**
   * Removes a record (if still current), kills its shell, and cancels whatever holds or waits on it.
   * Reports lost state to listeners when `report` is set and a shell existed. Returns whether one existed.
   */
  private discard(chatId: string, record: ShellRecord, report: boolean, reason = 'closed'): boolean {
    if (this.records.get(chatId) === record) this.records.delete(chatId);
    const shell = record.shell;
    record.shell = undefined;

    // Killing first gives a running command the kill's status rather than an interrupt.
    shell?.kill(reason);
    record.lifetime.abort(resetError());
    if (shell && report) {
      for (const listener of [...this.listeners]) listener(chatId, 'Bash shell state was lost. The next authorized call starts a fresh shell.');
    }
    return !!shell;
  }

  /** Kills every shell before returning, because the app may exit right after, and refuses new calls. */
  dispose(): void {
    this.disposed = true;
    for (const record of this.records.values()) {
      record.shell?.kill('closed', true);
      record.shell = undefined;
      record.lifetime.abort(resetError());
    }
    this.records.clear();
    this.listeners.clear();
  }
}
