import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { requestHash } from './permissions';

export interface BashConfiguration { enabled: boolean; windowsPath: string; linuxPath: string; launchFingerprint?: string }
export interface BashHost { platform: string; home: string; path: string; environment: NodeJS.ProcessEnv }
export interface BashSource {
  shellPath: string; shellType: 'bash' | 'git-bash'; shellArgs: string[];
  initialDirectory: string; host: string; fingerprint: string; env?: Record<string, string>;
}
export interface BashAvailability { status: string; source?: BashSource }

/** Describes the machine this process runs on, which is where Bash runs. */
export function localBashHost(): BashHost {
  return { platform: process.platform, home: homedir(), path: process.env.PATH ?? '', environment: process.env };
}

/**
 * Returns the arguments that start Bash as a headless login shell on pipes. A non-interactive login shell
 * reads the login profile (Git Bash sets up PATH there) but never prints a prompt or echoes its input,
 * so the only stdout text is what commands and the protocol markers write.
 */
export function bashLaunchArgs(): string[] {
  return ['--login'];
}

/** Resolves a host-local executable; discovery never runs a shell or installs software. */
export function discoverBash(config: BashConfiguration, workspace: string, directory: string | undefined,
  host: BashHost = localBashHost()): BashAvailability {
  if (!config.enabled) return { status: 'Disabled in aigent.bash.enabled.' };
  if (!['win32', 'linux'].includes(host.platform)) {
    return { status: 'Unavailable: Bash supports Git Bash on Windows and Bash on Linux.' };
  }

  // Windows candidates must belong to Git for Windows, excluding WSL and GUI launchers.
  const windows = host.platform === 'win32';
  const override = windows ? config.windowsPath : config.linuxPath;
  const candidates = windows ? [
    join(host.environment.ProgramW6432 ?? 'C:/Program Files', 'Git/bin/bash.exe'),
    join(host.environment.ProgramFiles ?? 'C:/Program Files', 'Git/bin/bash.exe'),
    join(host.environment['ProgramFiles(x86)'] ?? 'C:/Program Files (x86)', 'Git/bin/bash.exe'),
    join(host.environment.LOCALAPPDATA ?? join(host.home, 'AppData/Local'), 'Programs/Git/bin/bash.exe'),
    ...host.path.split(delimiter).filter(Boolean).flatMap(entry => [
      join(dirname(entry), 'bin/bash.exe'), join(dirname(dirname(entry)), 'bin/bash.exe')
    ])
  ] : ['/bin/bash', '/usr/bin/bash', ...host.path.split(':').filter(Boolean).map(entry => join(entry, 'bash'))];

  for (const candidate of override ? [override] : candidates) {
    try {
      if (!isAbsolute(candidate) || !statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      const shellPath = realpathSync(candidate);
      if (windows) {
        if (!/[\\/]bin[\\/]bash\.exe$/i.test(shellPath)) continue;
        const root = dirname(dirname(shellPath));
        if (!statSync(join(root, 'cmd/git.exe')).isFile() || !statSync(join(root, 'usr/bin/bash.exe')).isFile()) continue;
      }

      // Launch options, host, configuration, workspace, and executable revision bind capabilities.
      const source = {
        shellPath, shellType: windows ? 'git-bash' as const : 'bash' as const,
        shellArgs: bashLaunchArgs(), initialDirectory: directory ?? host.home,
        host: host.platform, ...(windows ? { env: { CHERE_INVOKING: '1' } } : {})
      };
      const executable = statSync(shellPath);
      return { status: `Ready: ${source.shellType} on ${source.host}`, source: { ...source,
        fingerprint: requestHash({ implementation: 2, config, workspace, ...source,
          inheritedEnvironment: requestHash(host.environment),
          executable: { size: executable.size, modified: executable.mtimeMs } }) } };
    } catch { /* Try the next installation; an explicit override never falls back. */ }
  }
  return { status: override ? 'Unavailable: configured Bash path is not a valid executable for this host.'
    : `Unavailable: ${windows ? 'Git for Windows' : 'Bash'} was not found. Configure a user-level Bash path.` };
}

/**
 * Quotes source as one Bash ANSI-C string (`$'...'`). Printable ASCII is kept, quotes and backslashes are
 * escaped, and every other byte of the UTF-8 encoding is written as `\xNN`. The result is pure ASCII on one
 * line, so it cannot end a protocol line early and does not depend on the pipe's encoding.
 */
export function bashQuote(source: string): string {
  let quoted = "$'";
  for (const byte of Buffer.from(source, 'utf8')) {
    if (byte === 0x27 || byte === 0x5c) quoted += '\\' + String.fromCharCode(byte);
    else if (byte >= 0x20 && byte < 0x7f) quoted += String.fromCharCode(byte);
    else quoted += '\\x' + byte.toString(16).padStart(2, '0');
  }
  return quoted + "'";
}

/** Returns a new random marker for {@link bashEnvelope} or {@link bashStartup}; command output cannot predict it. */
export function newBashMarker(): string {
  return `__AIGENT_${randomUUID().replace(/-/g, '')}`;
}

/**
 * Builds shell source that prints `\nMARKER VALUE DIRECTORY\n`. `pwd -W` gives the Windows form of the
 * directory (`C:/...`) in Git Bash without starting a process; other hosts fall back to plain `pwd`.
 * An empty directory means it is unknown.
 */
function endLine(marker: string, value: string): string {
  return `builtin printf '\\n%s %s ' ${marker} ${value}; builtin pwd -W 2>/dev/null || builtin pwd`;
}

/**
 * Builds the line that runs one command in the persistent shell. It prints the start marker, evaluates the
 * source in the current shell (so `cd`, variables, and functions persist) with stdin from `/dev/null`, then
 * prints the end line with the exit status and the current directory (see {@link endLine}).
 *
 * The source runs inside a one-pass loop, and an INT trap breaks out of every loop. So SIGINT to the shell's
 * process group ends the running program and skips the remaining top-level commands, like Ctrl+C at a
 * prompt, while the shell itself survives. Inside a shell function the break cannot leave the function, so
 * its remaining commands still run. The trap is set again on every call in case a command replaced it.
 */
export function bashEnvelope(source: string, startMarker: string, endMarker: string): string {
  return `builtin printf '%s\\n' ${startMarker}; builtin trap 'builtin break 1000 2>/dev/null' INT; `
    + `for __aigent_pass in 1; do builtin eval -- ${bashQuote(source)} < /dev/null; done; ${endLine(endMarker, '"$?"')}\n`;
}

/**
 * Builds the startup line: merge stderr into stdout for the rest of the shell's life, then print the ready
 * marker with the shell's process group and its directory. Git Bash reports its MSYS process group in
 * `/proc/$$/pgid`; other hosts start the shell as its own group leader, so `$$` is the group there.
 */
export function bashStartup(readyMarker: string): string {
  return 'exec 2>&1; { IFS= read -r __aigent_pgid < /proc/$$/pgid; } 2>/dev/null || __aigent_pgid=$$; '
    + `${endLine(readyMarker, '"${__aigent_pgid:-0}"')}\n`;
}

/** Converts a directory reported by `pwd -W` (`C:/Users/x`) to backslash form; anything else is unchanged. */
export function windowsPath(reported: string): string {
  return /^[A-Za-z]:\//.test(reported) || reported.startsWith('//') ? reported.replace(/\//g, '\\') : reported;
}

/** Removes terminal control sequences across chunk boundaries with constant parser state. */
export class TerminalText {
  private state: 'text' | 'escape' | 'escapeIntermediate' | 'csi' | 'string' | 'stringEscape' = 'text';
  private carriageReturn = false;

  /** Produces normalized combined terminal text; control payloads are never interpreted as results. */
  push(chunk: string, maxChars = Number.MAX_SAFE_INTEGER): string {
    const output: string[] = [];
    let length = 0;
    const write = (value: string) => {
      if (length >= maxChars) return;
      const retained = value.slice(0, maxChars - length);
      output.push(retained); length += retained.length;
    };
    for (const character of chunk) {
      if (this.state === 'stringEscape') {
        this.state = character === '\\' ? 'text' : 'string';
        continue;
      }
      if (this.state === 'string') {
        if (character === '\x07' || character === '\x9c') this.state = 'text';
        else if (character === '\x1b') this.state = 'stringEscape';
        continue;
      }
      if (this.state === 'csi') {
        if (character >= '@' && character <= '~') this.state = 'text';
        continue;
      }
      if (this.state === 'escapeIntermediate') {
        if (character >= '0' && character <= '~') this.state = 'text';
        continue;
      }
      if (this.state === 'escape') {
        this.state = character === '[' ? 'csi' : [']', 'P', '^', '_', 'X'].includes(character) ? 'string'
          : character >= ' ' && character <= '/' ? 'escapeIntermediate' : 'text';
        continue;
      }

      // CRLF becomes one newline, including when split between read chunks.
      if (this.carriageReturn) {
        write('\n');
        this.carriageReturn = false;
        if (character === '\n') continue;
      }
      if (character === '\r') this.carriageReturn = true;
      else if (character === '\x1b') this.state = 'escape';
      else if (character === '\x9b') this.state = 'csi';
      else if (['\x90', '\x9d', '\x9e', '\x9f'].includes(character)) this.state = 'string';
      else if (character === '\n' || character === '\t' || character >= ' ' && !/[\x7f-\x9f]/.test(character)) write(character);
    }
    return output.join('');
  }

  /** Flushes a trailing carriage return without retaining incomplete escape payloads. */
  finish(): string { const result = this.carriageReturn ? '\n' : ''; this.carriageReturn = false; return result; }
}

/** Compares known shell directories using host path normalization. */
export function sameDirectory(a: string, b: string): boolean {
  return process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);
}
