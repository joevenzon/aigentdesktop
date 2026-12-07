import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createSession, forkSession, sameWorkspace, SessionStore, sessionWorkspace } from '../src/store';
import { newTurn } from '../src/agent';
import { validateImages } from '../src/images';
import { png } from './helpers';

test('Queued atomic snapshots persist across store instances; interrupted turns recover and delete works', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aigent-store-'));
  try {
    const store = new SessionStore(directory), session = createSession();
    session.workspaceInstructions = { path: '/project/agents.md', text: 'Use SVN.' };
    session.turns.push(newTurn('hello', validateImages([{ dataUrl: png }])));
    session.turns[0]!.enabledTools = [];
    session.turns[0]!.availableTools = [{ name: 'bash', label: 'bash', group: 'Built-in tools', description: 'Run Bash' }];
    session.turns[0]!.assistantCreatedAt = new Date(2000).toISOString();
    session.updatedAt = new Date(7000).toISOString();
    session.turns[0]!.parts = [
      { id: 'r', kind: 'reasoning', text: 'Plan', startedAt: 1000 },
      { id: 't', kind: 'tool', name: 'tool', arguments: '{}', status: 'running', startedAt: 2000 },
      { id: 'q', kind: 'tool', name: 'later', arguments: '{}', status: 'queued' },
      { id: 'd', kind: 'tool', name: 'finished', arguments: '{}', status: 'done', startedAt: 1000, endedAt: 4000 }
    ];
    const first = store.save(session); session.title = 'Renamed'; const second = store.save(session);
    await Promise.all([first, second]);
    const restored = await new SessionStore(directory).load(session.id);
    assert.deepEqual(restored.workspaceInstructions, session.workspaceInstructions);
    assert.equal(restored.title, 'Renamed'); assert.equal(restored.turns[0]!.status, 'stopped'); assert.equal(restored.turns[0]!.images[0]!.dataUrl, png);
    assert.equal(restored.turns[0]!.assistantCreatedAt, new Date(2000).toISOString());
    assert.deepEqual(restored.turns[0]!.enabledTools, []);
    assert.deepEqual(restored.turns[0]!.availableTools, session.turns[0]!.availableTools);
    const parts = restored.turns[0]!.parts;
    assert.ok('endedAt' in parts[0]! && parts[0].endedAt === 7000);
    assert.ok(parts[1]!.kind === 'tool' && parts[1]!.status === 'cancelled' && parts[1]!.endedAt === 7000);
    assert.ok(parts[2]!.kind === 'tool' && parts[2]!.status === 'cancelled' && parts[2]!.startedAt === undefined);
    assert.ok(parts[3]!.kind === 'tool' && parts[3]!.endedAt === 4000);
    assert.equal((await store.list()).length, 1); await store.delete(session.id); assert.equal((await store.list()).length, 0);
    await assert.rejects(store.load('../../private'), /Invalid session id/);
  } finally {
    assert.equal(dirname(resolve(directory)), resolve(tmpdir())); assert.ok(basename(directory).startsWith('aigent-store-'));
    await rm(directory, { recursive: true, force: true });
  }
});
test('Chat workspaces are recorded, inferred for older chats, kept by forks, and listed in summaries', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aigent-store-'));
  try {
    // Older chats fall back to their file-change folder, then their agents.md folder.
    const project = resolve(directory, 'project');
    assert.equal(sessionWorkspace({}), undefined);
    assert.equal(sessionWorkspace({ workspaceInstructions: { path: join(project, 'AGENTS.md'), text: 'Rules' } }), project);
    assert.equal(sessionWorkspace({ fileChangesWorkspace: project, workspaceInstructions: { path: '/elsewhere/agents.md', text: 'Rules' } }), project);
    assert.equal(sessionWorkspace({ workspace: '/recorded', fileChangesWorkspace: project }), '/recorded');
    assert.equal(sameWorkspace(project, join(project, '.')), true);
    assert.equal(sameWorkspace(project, resolve(directory, 'other')), false);
    if (process.platform === 'win32') assert.equal(sameWorkspace(project, project.toUpperCase()), true);

    // Forks inherit the source folder, and summaries expose it for history filtering.
    const session = createSession();
    session.workspaceInstructions = { path: join(project, 'agents.md'), text: 'Rules' };
    session.turns.push(newTurn('first', []));
    const { session: fork } = forkSession(session, session.turns[0]!.id);
    assert.equal(fork.workspace, project);
    const store = new SessionStore(join(directory, 'sessions'));
    await store.save(session);
    assert.equal((await store.list())[0]!.workspace, project);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('Image validation rejects unsupported or mislabeled payloads', () => {
  assert.equal(validateImages([{ name: 'pixel', dataUrl: png }])[0]!.name, 'pixel');
  assert.throws(() => validateImages([{ dataUrl: 'data:image/png;base64,PHNjcmlwdD4=' }]), /does not match/);
  assert.throws(() => validateImages([{ dataUrl: 'data:image/svg+xml;base64,PHN2Zz4=' }]), /must be/);
});
