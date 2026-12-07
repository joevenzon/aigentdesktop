import { stat } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { parseFileReference, type FileReference } from './file-links';

/** A validated file link, resolved to an existing file. */
export interface ResolvedFileReference { path: string; line?: number; column?: number }

/**
 * Checks a file link that the user clicked and resolves it to an existing regular file.
 * Relative paths resolve against the workspace folder. Throws a user-facing error for an
 * invalid link or a missing file. The caller shows the file; this function only reads metadata.
 */
export async function resolveFileReference(input: FileReference, workspaceFolder: string): Promise<ResolvedFileReference> {
  const reference = parseFileReference(input.path, true);
  if (!reference || reference.line !== undefined || reference.path !== input.path) throw new Error('Invalid file path.');
  for (const value of [input.line, input.column]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) throw new Error('File lines and columns must be positive integers.');
  }
  if (input.column !== undefined && input.line === undefined) throw new Error('A column requires a line number.');

  // Accept both slash styles and Windows drive paths written with forward slashes.
  const path = reference.path.replaceAll('\\', '/');
  const absolute = isAbsolute(path) || /^[a-z]:\//i.test(path);
  const candidate = absolute ? resolve(path) : join(workspaceFolder, path);

  // Only an existing regular file can be opened; other errors keep their own explanation.
  try {
    if (!(await stat(candidate)).isFile()) throw new Error(`Not a file: ${input.path}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`File not found: ${input.path}`);
    throw error;
  }
  return { path: candidate, ...(input.line === undefined ? {} : { line: input.line }),
    ...(input.column === undefined ? {} : { column: input.column }) };
}
