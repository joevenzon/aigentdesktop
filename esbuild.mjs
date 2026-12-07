import { context } from 'esbuild';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

async function writeDependencyNotices(metafile) {
  const roots = new Set();
  for (const input of Object.keys(metafile.inputs)) {
    const segments = input.replaceAll('\\', '/').split('/');
    const index = segments.lastIndexOf('node_modules');
    if (index >= 0) roots.add(segments.slice(0, index + (segments[index + 1].startsWith('@') ? 3 : 2)).join('/'));
  }
  const notices = await Promise.all([...roots].sort().map(async root => {
    const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    const licenses = (await readdir(root)).filter(file => /^(licen[sc]e|copying|third-?party-?notices)([._-].*)?$/i.test(file));
    const texts = await Promise.all(licenses.map(file => readFile(join(root, file), 'utf8')));
    return `${pkg.name} ${pkg.version}\nLicense: ${pkg.license ?? 'See package license'}\n\n${texts.join('\n\n')}`;
  }));
  await writeFile('THIRD_PARTY_NOTICES.txt', 'Licenses for dependencies bundled in Aigent Desktop\n\n' + notices.join('\n\n' + '='.repeat(72) + '\n\n'));
}
const metafiles = new Map();
let noticeWrites = Promise.resolve();
function noticesPlugin(name) {
  return { name: 'dependency-notices', setup(plugin) {
    plugin.onEnd(async result => {
      if (!result.metafile) return;
      metafiles.set(name, result.metafile);
      noticeWrites = noticeWrites.then(() => writeDependencyNotices({
        inputs: Object.assign({}, ...[...metafiles.values()].map(file => file.inputs))
      }));
      await noticeWrites;
    });
  } };
}
// Each bundle: the Electron main process, the sandboxed preloads, the chat UI, and the file viewer.
const watch = process.argv.includes('--watch');
const common = { bundle: true, sourcemap: true, minify: !watch, logLevel: 'info', metafile: true };
const builds = await Promise.all([
  context({ ...common, entryPoints: ['src/main/main.ts'], platform: 'node', format: 'cjs', target: 'node22',
    outfile: 'dist/main.js', external: ['electron'], plugins: [noticesPlugin('main')] }),
  context({ ...common, entryPoints: { preload: 'src/main/preload.ts', 'prompt-preload': 'src/main/prompt-preload.ts',
    'welcome-preload': 'src/main/welcome-preload.ts', 'viewer-preload': 'src/main/viewer-preload.ts' }, platform: 'node', format: 'cjs', target: 'chrome130',
    outdir: 'dist', external: ['electron'] }),
  context({ ...common, entryPoints: ['media/app.js'], platform: 'browser', format: 'iife', target: 'es2022',
    outfile: 'dist/app.js', plugins: [noticesPlugin('app')] }),
  // The viewer pane: Monaco with its CSS and icon font, and the worker that computes diffs.
  context({ ...common, entryPoints: { viewer: 'media/viewer.js', 'editor.worker': 'monaco-editor/editor/editor.worker.js' },
    platform: 'browser', format: 'iife', target: 'es2022', outdir: 'dist/viewer', loader: { '.ttf': 'file' },
    plugins: [noticesPlugin('viewer')] })
]);
if (watch) await Promise.all(builds.map(build => build.watch()));
else {
  try { for (const build of builds) await build.rebuild(); }
  finally { await Promise.all(builds.map(build => build.dispose())); }
}
