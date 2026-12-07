import type { Authorization, CallObserver, ShellExecutionContext } from './approvals';
import type { BashSource } from './bash';
import type { Disposable } from './host';
import type { ToolResult } from './types';

/**
 * Grants one Bash call exclusive use of a chat's shell from approval through execution.
 * `check` throws when the shell generation, directory, or ownership changed since `context` was captured.
 * The holder must call `release` exactly once, normally in a `finally` block.
 */
export interface ShellLease {
  context: ShellExecutionContext;
  signal: AbortSignal;
  check(): void;
  execute(command: string, timeout: number, authorization: Authorization, observer?: CallObserver): Promise<ToolResult>;
  release(): void;
}

/**
 * Owns one persistent Bash shell per chat and serializes the calls made in it.
 * Resetting a chat's shell cancels its work and discards all shell state.
 */
export interface ShellSessions extends Disposable {
  /** Waits for the chat's shell slot without starting a shell. Rejects when `signal` aborts first. */
  acquire(chatId: string, title: string, source: BashSource, signal: AbortSignal, checkSource: () => void): Promise<ShellLease>;
  /**
   * Cancels the chat's work and discards its shell. Returns true when a running shell was discarded, which
   * also fires {@link onDidLoseState}; returns false when the chat had no shell.
   */
  reset(chatId: string, reason?: string): boolean;
  /** Resets every chat's shell, for example after a settings change. */
  resetAll(): void;
  /**
   * Reports a chat whose shell was discarded by a reset while it was running, with a notice for the user.
   * A shell that exits or is killed during a call is reported in that call's result instead.
   */
  onDidLoseState(listener: (chatId: string, notice: string) => void): Disposable;
}
