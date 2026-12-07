import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { readWorkspaceInstructions } from '../src/instructions';
import { requestBody } from '../src/api';
import { newTurn } from '../src/agent';
import { createSession } from '../src/store';
import { conversationContext } from '../src/types';
import { outputMessage, turnSettings } from './helpers';

test('Workspace guidance is optional, root-only, and case insensitive', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aigent-instructions-'));
  try {
    assert.equal(await readWorkspaceInstructions(), undefined);
    assert.equal(await readWorkspaceInstructions(directory), undefined);

    // Nested guidance does not replace the main folder's instructions.
    await mkdir(join(directory, 'nested'));
    await writeFile(join(directory, 'nested', 'AGENTS.md'), 'Nested rules');
    assert.equal(await readWorkspaceInstructions(directory), undefined);

    for (const name of ['agents.md', 'AGENTS.md', 'Agents.md']) {
      const path = join(directory, name);
      await writeFile(path, '\uFEFF# Project rules\n\nUse SVN.\n');
      assert.deepEqual(await readWorkspaceInstructions(directory), { path, text: '\uFEFF# Project rules\n\nUse SVN.\n' });

      await writeFile(path, ' \n\t');
      assert.equal(await readWorkspaceInstructions(directory), undefined);
      await rm(path);
    }

    // A matching directory or unavailable root reports a read failure to the caller.
    await mkdir(join(directory, 'agents.md'));
    await assert.rejects(readWorkspaceInstructions(directory));
    await assert.rejects(readWorkspaceInstructions(join(directory, 'missing')));
  } finally {
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    assert.ok(basename(directory).startsWith('aigent-instructions-'));
    await rm(directory, { recursive: true, force: true });
  }
});

test('Both API formats replay one instruction snapshot before all user prompts', () => {
  const session = createSession();
  session.workspaceInstructions = { path: '/project/agents.md', text: 'Use SVN.' };
  const first = newTurn('First prompt', []);
  first.context = [outputMessage('First answer')];
  session.turns.push(first, newTurn('Follow-up', []));

  // Provider conversion must keep guidance ahead of history and preserve system instructions.
  for (const apiMode of ['responses', 'chatCompletions'] as const) {
    const body = requestBody({ ...turnSettings, apiMode, systemPrompt: 'System rules' }, conversationContext(session), []);
    const messages = apiMode === 'responses' ? body.input : body.messages.slice(1);
    assert.equal(messages.length, 4);
    assert.equal(messages[0].role, 'user');
    assert.equal(messages[0].content[0].text, 'Workspace instructions (/project/agents.md):\n\nUse SVN.');
    assert.equal(messages[1].content[0].text, 'First prompt');
    assert.equal(messages[2].role, 'assistant');
    assert.equal(messages[3].content[0].text, 'Follow-up');
    assert.equal(apiMode === 'responses' ? body.instructions : body.messages[0].content, 'System rules');
  }
});
