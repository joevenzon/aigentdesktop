import { existsSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Finds the ripgrep executable bundled with the app (E9). `appRoot` is the app's root folder: the
 * project folder in development, or the `resources/app.asar` path when packaged, whose native files
 * live in the sibling `app.asar.unpacked` folder. Returns undefined when no bundled copy exists,
 * so the caller can fall back to `rg` on PATH.
 */
export function findBundledRipgrep(appRoot: string, platform = process.platform, arch = process.arch): string | undefined {
  const executable = platform === 'win32' ? 'rg.exe' : 'rg';
  const relative = join('node_modules', '@vscode', `ripgrep-${platform}-${arch}`, 'bin', executable);
  const roots = appRoot.endsWith('.asar') ? [`${appRoot}.unpacked`, appRoot] : [appRoot];
  return roots.map(root => join(root, relative)).find(candidate => existsSync(candidate));
}
