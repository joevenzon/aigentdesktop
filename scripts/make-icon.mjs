// Renders the app icon to build/icon.png (256x256), which electron-builder converts to the Windows
// .ico for the executable, installer, and shortcuts. The artwork is the chat bubble from
// media/chat.svg, drawn in white on a rounded accent-colored square.
// Run with Electron so Chromium does the rasterizing: npx electron scripts/make-icon.mjs
import { app, BrowserWindow } from 'electron';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SIZE = 256;
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'build', 'icon.png');

// Render at exactly one pixel per CSS pixel, whatever the display scaling is.
app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.commandLine.appendSwitch('high-dpi-support', '1');

// The bubble keeps its 24-unit view box and outline; only its color and placement change.
const bubble = readFileSync(join(root, 'media', 'chat.svg'), 'utf8')
  .replaceAll('currentColor', '#ffffff')
  .replace('<svg ', '<svg width="176" height="176" style="position:absolute;left:40px;top:44px" ');

const html = `<!DOCTYPE html><html><body style="margin:0;background:transparent;overflow:hidden">
<div style="position:absolute;inset:8px;border-radius:52px;background:linear-gradient(145deg,#3b82f6,#1d4ed8)"></div>
${bubble}</body></html>`;

/** Draws the page offscreen with a transparent background, captures it, and writes the PNG. */
async function render() {
  const window = new BrowserWindow({ width: SIZE, height: SIZE, show: false, frame: false, transparent: true,
    useContentSize: true, webPreferences: { offscreen: true } });
  await window.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  await new Promise(resolve => setTimeout(resolve, 300));
  const image = (await window.webContents.capturePage()).resize({ width: SIZE, height: SIZE, quality: 'best' });

  // Save the result.
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, image.toPNG());
  console.log(`Wrote ${output} (${image.getSize().width}x${image.getSize().height})`);
}

// Electron's ESM entry must not block on readiness at the top level, so the work runs from a callback.
app.whenReady().then(render).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
