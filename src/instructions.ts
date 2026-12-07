import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { WorkspaceInstructions } from './types';

/** Reads root-level agent instructions for a new chat; missing or blank files produce no context. */
export async function readWorkspaceInstructions(directory?: string): Promise<WorkspaceInstructions | undefined> {
  if (!directory) return undefined;

  // Match casing on every host and prefer the conventional spelling if several files exist.
  const names = await readdir(directory);
  const candidates = names.filter(name => name.toLowerCase() === 'agents.md').sort();
  const name = candidates.includes('AGENTS.md') ? 'AGENTS.md' : candidates[0];
  if (!name) return undefined;

  const path = join(directory, name);
  const text = await readFile(path, 'utf8');
  return text.trim() ? { path, text } : undefined;
}
