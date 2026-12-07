import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ApprovalManager, AuthorizationState, PermissionError, ToolAuthorizer, ToolRequest } from '../src/approvals';
import { BashAvailability, bashEnvelope, bashQuote, bashStartup, discoverBash, sameDirectory, TerminalText, windowsPath } from '../src/bash';
import { BashSessions } from '../src/bash-sessions';
import { BuiltinToolRegistry } from '../src/builtin-tools';
import { PermissionEngine } from '../src/permissions';
import type { ToolResult } from '../src/types';

const config = { enabled: true, windowsPath: '', linuxPath: '' };

/** Removes a folder, retrying while killed shells still hold it as their working directory. */
async function removeFolder(folder: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try { rmSync(folder, { recursive: true, force: true }); return; } catch (error) {
      if (attempt >= 50) throw error;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
}

/**
 * Builds a workspace, real Bash sessions, and an approval manager that allows every call unless a test
 * changes the policy. Returns undefined (skipping the test) when this machine has no supported Bash.
 */
function shellFixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'aigent-bash-'));
  const workspace = join(directory, 'workspace');
  mkdirSync(workspace);
  const availability: BashAvailability = discoverBash(config, 'test', workspace);
  const source = availability.source;
  if (!source) {
    t.skip('No supported local Bash installation.');
    rmSync(directory, { recursive: true, force: true });
    return undefined;
  }

  // Every call is allowed by policy unless a test replaces the engine.
  const state: AuthorizationState = { workspace: 'test', revision: 'allow', servers: new Map(),
    builtins: new Map([['bash', source.fingerprint]]), engine: new PermissionEngine([{ source: 'User', value: 'allow' }]) };
  const manager = new ApprovalManager(() => state, () => undefined, () => undefined);
  const sessions = new BashSessions({ interruptMs: 1500 });
  const notices: string[] = [];
  sessions.onDidLoseState((chatId, text) => notices.push(`${chatId}: ${text}`));
  t.after(async () => {
    sessions.dispose();
    manager.dispose();
    await removeFolder(directory);
  });

  // Each tool is one turn of one chat; `authorizer` replaces the approval manager.
  const tool = (chat = 'chat', timeoutMs = 20000, authorizer?: ToolAuthorizer) =>
    new BuiltinToolRegistry(sessions, chat, 'Title', timeoutMs, () => availability,
      authorizer ?? manager.forTurn(chat, `turn-${Math.random()}`, () => 'normal'));
  const run = (registry: BuiltinToolRegistry, command: string, timeoutMs?: number, signal = new AbortController().signal) =>
    registry.call('bash', { command, ...(timeoutMs ? { timeout_ms: timeoutMs } : {}) }, signal);
  return { workspace, source, state, sessions, notices, tool, run };
}

/** Allows every call and records each request, like an approval manager with a permissive policy. */
function spyAuthorizer(seen: (request: ToolRequest) => void): ToolAuthorizer {
  return {
    acceptServer: async () => undefined, checkServer: () => undefined,
    authorize: async request => { seen(request); return { check: () => undefined }; }
  };
}

// ----- Protocol helpers -----

test('Quoting keeps source on one ASCII line, and envelopes are single lines', () => {
  assert.equal(bashQuote("echo 'a\\b' é\necho \tdone"), "$'echo \\'a\\\\b\\' \\xc3\\xa9\\x0aecho \\x09done'");
  const envelope = bashEnvelope('x\ny', '__S', '__E');
  assert.equal(envelope.split('\n').filter(Boolean).length, 1);
  assert.ok(envelope.endsWith('\n'));
  assert.ok([...envelope].every(character => character.charCodeAt(0) < 0x7f));
  assert.equal(bashStartup('__R').split('\n').filter(Boolean).length, 1);
});

test('Terminal controls are removed across chunks', () => {
  const text = new TerminalText();
  const output = text.push('a\x1b[31mred\x1b[') + text.push('0m\r') + text.push('\nb\x1b]0;tit') + text.push('le\u0007c\r') + text.finish();
  assert.equal(output, 'ared\nbc\n');
});

test('Reported directories convert to Windows form and compare by host rules', () => {
  assert.equal(windowsPath('C:/Users/x y'), 'C:\\Users\\x y');
  assert.equal(windowsPath('//server/share'), '\\\\server\\share');
  assert.equal(windowsPath('/usr/bin'), '/usr/bin');
  if (process.platform === 'win32') assert.ok(sameDirectory('c:\\Work\\', 'C:\\work'));
});

test('Quoted source preserves quoting, multiline source, functions, exports, and cwd in a real Bash process', t => {
  const source = discoverBash(config, 'test', process.cwd()).source;
  if (!source) { t.skip('No supported local Bash installation.'); return; }
  const value = "quote ' double \" backslash \\ tabs\t Unicode 雪 C1 \u0085 $() `literal`\nsecond line";
  const quote = (text: string) => `'${text.replace(/'/g, "'\\''")}'`;
  const first = `export AIGENT_ENVELOPE_TEST=${quote(value)}\nfunction aigent_test_fn() { printf '%s' "$AIGENT_ENVELOPE_TEST"; }\ncd /`;
  const second = '[[ "$PWD" == / ]] || exit 17\naigent_test_fn';
  const script = `builtin eval -- ${bashQuote(first)}\nbuiltin eval -- ${bashQuote(second)}\n`;

  // Feed source on stdin so Windows process-argument quoting cannot alter the script under test.
  const output = execFileSync(source.shellPath, ['--noprofile', '--norc'], { input: script, encoding: 'utf8', timeout: 5000 });
  assert.equal(output, value);
});

test('Discovery accepts only Git for Windows layouts, and the fingerprint follows the workspace', t => {
  if (process.platform !== 'win32') { t.skip('Git for Windows layouts apply to Windows only.'); return; }
  const directory = mkdtempSync(join(tmpdir(), 'aigent-git-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  // A fake install: bin\bash.exe next to cmd\git.exe and usr\bin\bash.exe, plus the GUI launcher.
  const git = join(directory, 'Programs', 'Git');
  for (const file of ['bin/bash.exe', 'cmd/git.exe', 'usr/bin/bash.exe', 'git-bash.exe']) {
    mkdirSync(dirname(join(git, file)), { recursive: true });
    writeFileSync(join(git, file), '');
  }

  // Found from the standard per-user folder and from a PATH entry.
  const host = (environment: NodeJS.ProcessEnv, path = '') => ({ platform: 'win32', home: directory, path, environment });
  const local = host({ LOCALAPPDATA: directory, ProgramW6432: directory, ProgramFiles: directory, 'ProgramFiles(x86)': directory });
  const found = discoverBash(config, 'test', 'C:\\work', local).source;
  assert.equal(found?.shellPath.toLowerCase(), join(git, 'bin', 'bash.exe').toLowerCase());
  assert.deepEqual(found?.shellArgs, ['--login']);
  assert.equal(discoverBash(config, 'test', 'C:\\work', host({ ...local.environment, LOCALAPPDATA: 'Z:\\none' }, join(git, 'cmd'))).source?.shellPath,
    found?.shellPath);

  // Launchers, the MSYS inner shell, and relative overrides are refused; an override never falls back.
  assert.equal(discoverBash({ ...config, windowsPath: join(git, 'git-bash.exe') }, 'test', 'C:\\work', local).source, undefined);
  assert.equal(discoverBash({ ...config, windowsPath: join(git, 'usr', 'bin', 'bash.exe') }, 'test', 'C:\\work', local).source, undefined);
  assert.equal(discoverBash({ ...config, windowsPath: 'bin\\bash.exe' }, 'test', 'C:\\work', local).source, undefined);

  // The fingerprint changes with the workspace, and an incomplete layout is refused.
  assert.notEqual(discoverBash(config, 'other', 'C:\\work', local).source?.fingerprint, found?.fingerprint);
  unlinkSync(join(git, 'cmd', 'git.exe'));
  assert.equal(discoverBash(config, 'test', 'C:\\work', local).source, undefined);
});

// ----- Real shell -----

test('Shell state persists across calls, and output is combined', async t => {
  const f = shellFixture(t);
  if (!f) return;
  const tool = f.tool();

  // cd, exports, and functions survive into a later turn; quoting and multiline source run as one call.
  mkdirSync(join(f.workspace, 'sub dir'));
  const first = await f.run(tool, "cd 'sub dir'\nexport GREETING=\"it's é\"\ngreet() { echo \"fn $1\"; }\necho out; echo err >&2");
  assert.equal(first.isError, false, `${first.summary} ${first.text}`);
  assert.equal(first.text, 'out\nerr\n');
  assert.match(first.summary!, /^Bash status: completed; exit code: 0\./);

  const second = await f.run(f.tool(), 'echo "$GREETING"; greet x; basename "$PWD"');
  assert.equal(second.text, "it's é\nfn x\nsub dir\n");

  // Nonzero exits are errors with the code; text resembling a marker does not end the call.
  const failed = await f.run(tool, "echo '\n__AIGENT_00 0 /'; (exit 3)");
  assert.equal(failed.isError, true);
  assert.match(failed.summary!, /^Bash status: completed; exit code: 3\./);
  assert.ok(failed.text.includes('__AIGENT_00 0 /'));

  // Empty output is a completed call with no text.
  const empty = await f.run(tool, 'true');
  assert.equal(empty.text, '');
  assert.equal(empty.isError, false);
});

test('Stdin is empty and output is bounded', async t => {
  const f = shellFixture(t);
  if (!f) return;
  f.sessions.limits.captureChars = 1000;

  // A reader of stdin sees end of file instead of the shell's next command.
  const read = await f.run(f.tool(), 'cat; echo done');
  assert.equal(read.text, 'done\n');

  // Large output is truncated in memory but fully drained, so the call still completes.
  const large = await f.run(f.tool(), 'for i in $(seq 1 20000); do echo line$i; done; echo end >&2');
  assert.equal(large.isError, false);
  assert.equal(large.text.length, 1000);
  assert.match(large.summary!, /truncated/);
});

test('Timeout and Stop end the command but keep the shell', async t => {
  const f = shellFixture(t);
  if (!f) return;
  const tool = f.tool();
  await f.run(tool, 'export KEEP=1');

  // A child process is ended; the shell reports the end and keeps its state.
  const started = Date.now();
  const timedOut = await f.run(tool, 'sleep 30; echo late', 500);
  assert.ok(Date.now() - started < 10000);
  assert.match(timedOut.summary!, /^Bash status: timeout;/);
  assert.ok(!timedOut.text.includes('late'));
  assert.ok(!timedOut.summary!.includes('discarded'));

  // Stop is reported as a cancellation.
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 500);
  const stopped = await f.run(tool, 'sleep 30', undefined, stop.signal);
  assert.match(stopped.summary!, /^Bash status: interrupted;/);
  assert.equal(stopped.outcome, 'permission_cancelled');
  assert.equal((await f.run(tool, 'echo $KEEP')).text, '1\n');
  assert.deepEqual(f.notices, []);
});

test('Busy or exited shells are discarded without replay', async t => {
  const f = shellFixture(t);
  if (!f) return;
  const tool = f.tool();
  await f.run(tool, 'export KEEP=1');

  // Even a builtin loop stops on interrupt, and the shell stays.
  let loop = await f.run(tool, 'while :; do :; done; echo after', 300);
  assert.match(loop.summary!, /^Bash status: timeout;/);
  assert.equal(loop.text, '');
  assert.ok(!loop.summary!.includes('discarded'));

  // A command that ignores SIGINT cannot be stopped without the shell, so the shell is discarded.
  loop = await f.run(tool, "trap '' INT; while :; do :; done", 300);
  assert.match(loop.summary!, /^Bash status: timeout; exit code: unknown\./);
  assert.match(loop.summary!, /discarded/);
  assert.equal((await f.run(tool, 'echo $KEEP')).text, '\n');

  // exit ends the shell; the next call starts a fresh one.
  const exited = await f.run(tool, 'export KEEP=2; exit 5');
  assert.match(exited.summary!, /^Bash status: closed; exit code: unknown\./);
  assert.equal(exited.isError, true);
  assert.equal((await f.run(tool, 'echo $KEEP')).text, '\n');
  assert.deepEqual(f.notices, []);
});

test('Decisions bind the shell, denied calls start nothing, and chats have separate shells', async t => {
  const f = shellFixture(t);
  if (!f) return;

  // A denied call starts no shell, so a reset reports nothing lost.
  f.state.engine = new PermissionEngine([{ source: 'User', value: { '@builtin/bash': 'deny' } }]);
  f.state.revision = 'deny';
  await assert.rejects(f.run(f.tool(), 'echo hi'), PermissionError);
  assert.equal(f.sessions.reset('chat'), false);
  assert.deepEqual(f.notices, []);

  // Approval requests carry the shell context.
  f.state.engine = new PermissionEngine([{ source: 'User', value: 'allow' }]);
  f.state.revision = 'allow';
  let context: Record<string, any> = {};
  const first = f.tool('chat', 20000, spyAuthorizer(request => { if (request.source?.kind === 'builtin') context = request.source.context; }));
  await f.run(first, 'export ONLY=chat');
  assert.equal(context.startupRequired, true);
  await f.run(first, 'true');
  assert.equal(context.startupRequired, false);
  assert.ok(sameDirectory(f.workspace, context.currentDirectory));

  // Another chat has its own shell.
  assert.equal((await f.run(f.tool('other'), 'echo $ONLY')).text, '\n');

  // Reset loses the state, reports it once, and changes the generation.
  const generation = context.generation;
  assert.equal(f.sessions.reset('chat'), true);
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0]!, /^chat: Bash shell state was lost/);
  assert.equal((await f.run(first, 'echo $ONLY')).text, '\n');
  assert.notEqual(context.generation, generation);
});

test('Concurrent calls in one chat run one at a time, and a reset during a call ends it as closed', async t => {
  const f = shellFixture(t);
  if (!f) return;
  const tool = f.tool();

  // The second call waits for the first, so it sees the first call's export.
  const results = await Promise.all([f.run(tool, 'sleep 1; export ORDER=first'), f.run(tool, 'echo $ORDER')]);
  assert.equal(results[1].text, 'first\n');

  // A reset while a command runs ends it at once, and the next call starts fresh.
  const running = f.run(tool, 'sleep 30');
  await new Promise(resolve => setTimeout(resolve, 500));
  const started = Date.now();
  assert.equal(f.sessions.reset('chat'), true);
  const result: ToolResult = await running;
  assert.ok(Date.now() - started < 5000);
  assert.match(result.summary!, /^Bash status: closed;/);
  assert.equal((await f.run(tool, 'echo $ORDER')).text, '\n');
});
