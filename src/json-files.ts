import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/**
 * Parses JSON with comments (JSONC): `//` and block comments and trailing commas are allowed.
 * Throws a SyntaxError for anything else that is not valid JSON.
 */
export function parseJsonc(text: string): unknown {
  let output = '';
  let index = 0;

  // Copy strings unchanged and drop comments that appear outside strings.
  while (index < text.length) {
    const character = text[index]!;
    if (character === '"') {
      const start = index++;
      while (index < text.length && text[index] !== '"') index += text[index] === '\\' ? 2 : 1;
      output += text.slice(start, ++index);
    } else if (character === '/' && text[index + 1] === '/') {
      while (index < text.length && text[index] !== '\n') index++;
    } else if (character === '/' && text[index + 1] === '*') {
      const end = text.indexOf('*/', index + 2);
      index = end < 0 ? text.length : end + 2;
    } else {
      output += character;
      index++;
    }
  }

  // Remove commas that directly precede a closing bracket or brace.
  const withoutTrailingCommas = output.replace(/("(?:[^"\\]|\\.)*")|,(\s*[}\]])/g, (match, string, closing) => string ?? closing);
  return withoutTrailingCommas.trim() ? JSON.parse(withoutTrailingCommas) : {};
}

/** Replaces a file's contents in one step by writing a temporary file in the same folder and renaming it. */
export async function writeFileAtomic(path: string, data: string | Uint8Array, mode = 0o600): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, data, { mode });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Synchronous form of {@link writeFileAtomic}, for shutdown paths that cannot wait. */
export function writeFileAtomicSync(path: string, data: string | Uint8Array, mode = 0o600): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, data, { mode });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Reads a JSON object file. Returns an empty object when the file does not exist; throws for other errors. */
export function readJsonObject(path: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  const value = parseJsonc(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${path} must contain a JSON object.`);
  return value as Record<string, unknown>;
}
