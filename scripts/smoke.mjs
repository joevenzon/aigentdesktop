// Developer smoke test: launches Aigent Desktop with an isolated user data folder, a local fake
// OpenAI-compatible endpoint, and DevTools remote debugging, then drives the UI and saves screenshots.
// Build first (npm run compile). Usage: node scripts/smoke.mjs <appRoot> <outDir> <chat|tools|viewer|welcome|setup>
// <appRoot> is the project folder, which runs the app with the development Electron, or the path of a
// packaged "Aigent Desktop.exe" (for example release/win-unpacked), which runs that build instead.
// Prints a JSON report; screenshots are written to <outDir>.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const [appRoot, outDir, scenario = 'chat'] = process.argv.slice(2);
const root = join(outDir, 'run-' + scenario);
rmSync(root, { recursive: true, force: true });
const userData = join(root, 'user-data'), localData = join(root, 'local'), workspace = join(root, 'my-project');
for (const dir of [userData, localData, workspace]) mkdirSync(dir, { recursive: true });
writeFileSync(join(workspace, 'AGENTS.md'), 'Smoke-test project instructions.');
writeFileSync(join(workspace, 'notes.txt'), 'hello from the workspace\n');

// A fake OpenAI-compatible endpoint: one streamed answer per request.
const requests = [];
const server = createServer((req, res) => {
  let body = '';
  req.on('data', chunk => { body += chunk; });
  req.on('end', () => {
    requests.push({ url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : undefined });
    if (req.url.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'fake-model' }] })); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const hasOutput = JSON.stringify(requests.at(-1).body?.input ?? '').includes('function_call_output');
    if (scenario === 'tools' && !hasOutput) {
      const call = [{ type: 'function_call', call_id: 'grep-1', name: 'grep', arguments: JSON.stringify({ pattern: 'hello' }) }];
      res.end(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', output: call } })}

`);
      return;
    }
    const text = 'Hello from the **fake model**. See `notes.txt` and [example](https://example.com).';
    const output = [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }];
    res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', output_index: 0, delta: text })}\n\n`);
    res.end(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', output, usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 } } })}\n\n`);
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const endpoint = `http://127.0.0.1:${server.address().port}/v1`;

// Seed user settings unless the scenario tests first-run setup.
if (scenario !== 'setup') {
  const profile = { id: 'default', name: 'Fake', credentialId: 'default', endpointUrl: endpoint, apiMode: 'responses', model: 'fake-model',
    temperature: null, maxContextTokens: 128000, reasoningSummary: true, reasoningEffort: 'off', supportedReasoningEfforts: [] };
  writeFileSync(join(userData, 'settings.json'), JSON.stringify({ 'aigent.modelProfiles': [profile], 'aigent.defaultProfileId': 'default' }));
}

const port = 9300 + Math.floor(Math.random() * 500);
// A packaged executable carries its app; the development Electron is given the project folder.
const packaged = appRoot.toLowerCase().endsWith('.exe');
const electron = packaged ? appRoot : join(appRoot, 'node_modules', 'electron', 'dist', 'electron.exe');
const appArgs = packaged ? [] : [appRoot];
const args = [...appArgs, `--user-data-dir=${userData}`, `--remote-debugging-port=${port}`, ...(scenario === 'welcome' || scenario === 'setup' ? [] : ['--folder', workspace])];
const child = spawn(electron, args, { env: { ...process.env, LOCALAPPDATA: localData }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
child.stdout.on('data', d => { log += d; }); child.stderr.on('data', d => { log += d; });

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Connects to the first page whose URL contains `fragment`. */
async function connect(fragment) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const target = targets.find(t => t.type === 'page' && t.url.includes(fragment));
      if (target) {
        const ws = new WebSocket(target.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
        let id = 0; const pending = new Map();
        ws.onmessage = event => { const msg = JSON.parse(event.data); if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); } };
        const send = (method, params = {}) => new Promise(resolve => { const n = ++id; pending.set(n, resolve); ws.send(JSON.stringify({ id: n, method, params })); });
        const evaluate = async expression => {
          const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
          if (result.result?.exceptionDetails) throw new Error(JSON.stringify(result.result.exceptionDetails));
          return result.result?.result?.value;
        };
        const shot = async name => {
          const result = await send('Page.captureScreenshot', { format: 'png' });
          writeFileSync(join(outDir, `${scenario}-${name}.png`), Buffer.from(result.result.data, 'base64'));
        };
        return { ws, send, evaluate, shot, url: target.url };
      }
    } catch { /* Not up yet. */ }
    await sleep(200);
  }
  throw new Error(`No page matching ${fragment}. Log:\n${log}`);
}

const waitFor = async (page, expression, label) => {
  for (let attempt = 0; attempt < 100; attempt++) { try { if (await page.evaluate(expression)) return; } catch { /* Page still loading. */ } await sleep(100); }
  throw new Error(`Timed out waiting for ${label}`);
};

const report = { scenario };
try {
  if (scenario === 'tools') {
    const page = await connect('index.html');
    await waitFor(page, `document.querySelector('#bashStatus').textContent.length > 0`, 'state');
    await page.evaluate(`(() => { const p = document.querySelector('#prompt'); p.value = 'Search for hello'; p.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#sendButton').click(); })()`);
    await waitFor(page, `document.querySelector('#messages').textContent.includes('fake model')`, 'final answer');
    await sleep(300);
    await page.evaluate(`document.querySelectorAll('#messages details').forEach(d => d.open = true)`);
    await sleep(200);
    await page.shot('2-tool-result');
    report.toolOutput = JSON.stringify(requests.at(-1).body.input.find(item => item.type === 'function_call_output')?.output ?? null).slice(0, 300);
  } else if (scenario === 'viewer') {
    const page = await connect('index.html');
    await waitFor(page, `document.querySelector('#bashStatus').textContent.length > 0`, 'state');
    report.sidebar = await page.evaluate(`(() => { const r = document.querySelector('#history').getBoundingClientRect(); return { x: r.left, width: r.width, height: r.height }; })()`);

    // Send a message, then open the file link in its answer.
    await page.evaluate(`(() => { const p = document.querySelector('#prompt'); p.value = 'Say hello'; p.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#sendButton').click(); })()`);
    await waitFor(page, `!!document.querySelector('#messages a.file-link')`, 'file link');
    await page.evaluate(`document.querySelector('#messages a.file-link').click()`);
    await waitFor(page, `!document.querySelector('#viewerSlot').hidden`, 'viewer slot');

    // The viewer page should cover the slot the chat page reserved.
    const viewer = await connect('viewer.html');
    await waitFor(viewer, `document.querySelectorAll('.tab').length === 1`, 'viewer tab');
    await sleep(500);
    report.slot = await page.evaluate(`(() => { const r = document.querySelector('#viewerSlot').getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height, window: innerWidth }; })()`);
    report.viewerSize = await viewer.evaluate(`({ width: innerWidth, height: innerHeight })`);
    report.viewerPath = await viewer.evaluate(`document.querySelector('#path').textContent`);
    await page.shot('1-chat-with-slot');
    await viewer.shot('2-viewer');

    // Moving the splitter with the keyboard widens the viewer, and the viewer follows.
    await page.evaluate(`(() => { const s = document.querySelector('#viewerSplitter'); for (let i = 0; i < 5; i++) s.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })); })()`);
    await sleep(500);
    report.slotAfterResize = await page.evaluate(`document.querySelector('#viewerSlot').getBoundingClientRect().width`);
    report.viewerAfterResize = await viewer.evaluate(`innerWidth`);

    // Closing the last tab gives the space back to the conversation.
    await viewer.evaluate(`document.querySelector('.tab .close').click()`);
    await waitFor(page, `document.querySelector('#viewerSlot').hidden`, 'viewer closed');
    report.mainWidthAfterClose = await page.evaluate(`document.querySelector('#main').getBoundingClientRect().width`);
  } else if (scenario === 'chat') {
    const page = await connect('index.html');
    await waitFor(page, `!!document.querySelector('#chatTitle') && document.querySelector('#bashStatus').textContent.length > 0`, 'state');
    await page.shot('1-empty');
    report.bashStatus = await page.evaluate(`document.querySelector('#bashStatus').textContent`);
    report.cssVar = await page.evaluate(`getComputedStyle(document.body).getPropertyValue('--foreground')`);

    // Send a message and wait for the fake answer.
    await page.evaluate(`(() => { const p = document.querySelector('#prompt'); p.value = 'Say hello'; p.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#sendButton').click(); })()`);
    await waitFor(page, `document.querySelector('#messages').textContent.includes('fake model')`, 'answer');
    await sleep(300);
    await page.shot('2-answer');
    report.messages = await page.evaluate(`document.querySelector('#messages').innerText.slice(0, 400)`);
    report.instructionsSent = JSON.stringify(requests.at(-1)?.body?.input ?? '').includes('Smoke-test project instructions');
    report.tools = (requests.at(-1)?.body?.tools ?? []).map(tool => tool.name);

    // Open settings to check that the form renders.
    await page.evaluate(`document.querySelector('#settingsButton').click()`);
    await sleep(400);
    await page.shot('3-settings');
    report.version = await page.evaluate(`document.querySelector('#appVersion').textContent`);

    // A second launch for the same folder must hand off and exit.
    const started = Date.now();
    const second = spawn(electron, [...appArgs, `--user-data-dir=${userData}`, '--folder', workspace], { env: { ...process.env, LOCALAPPDATA: localData } });
    report.secondInstanceExit = await new Promise(resolve => { second.on('exit', code => resolve({ code, ms: Date.now() - started })); setTimeout(() => { second.kill(); resolve('still running'); }, 15000); });

    // Set an API key through the host's prompt window.
    await page.evaluate(`document.querySelector('#keyButton').click()`);
    const prompt = await connect('prompt.html');
    await waitFor(prompt, `document.querySelector('#title').textContent.length > 0`, 'prompt');
    await prompt.shot('4-prompt');
    report.promptType = await prompt.evaluate(`document.querySelector('#input').type`);
    await prompt.evaluate(`(() => { document.querySelector('#input').value = 'sk-from-prompt'; document.querySelector('#ok').click(); })()`);
    await waitFor(page, `!document.querySelector('#keyStatus').textContent.startsWith('No')`, 'key saved');
    report.keyStatus = await page.evaluate(`document.querySelector('#keyStatus').textContent`);
    await page.evaluate(`document.querySelector('#closeSettings').click()`);
    await sleep(800);
    await page.evaluate(`(() => { const p = document.querySelector('#prompt'); p.value = 'With key'; p.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#sendButton').click(); })()`);
    await sleep(1500);
    report.lastAuth = requests.at(-1)?.auth ?? null; report.requestCount = requests.length; await page.shot("5-after-key");
    report.messagesAfterKey = await page.evaluate(`document.querySelector("#messages").innerText.slice(-300)`);
    report.notice = await page.evaluate(`document.querySelector("#noticeText").textContent`);
  } else {
    const page = await connect('welcome.html');
    await waitFor(page, `document.querySelector('#version').textContent.length > 0`, 'welcome state');
    await sleep(300);
    await page.shot('1-welcome');
    report.setupVisible = await page.evaluate(`!document.querySelector('#setup').hidden`);
    if (scenario === 'setup') {
      await page.evaluate(`(() => { document.querySelector('#endpointUrl').value = ${JSON.stringify(endpoint)}; document.querySelector('#model').value = 'fake-model'; document.querySelector('#apiKey').value = 'sk-smoke'; document.querySelector('#testButton').click(); })()`);
      await waitFor(page, `document.querySelector('#setupStatus').textContent === 'Connected.'`, 'connection test');
      await page.shot('2-tested');
      await page.evaluate(`document.querySelector('#saveButton').click()`);
      await waitFor(page, `document.querySelector('#setup').hidden`, 'setup saved');
      await page.shot('3-saved');
      report.authSent = requests.find(r => r.url.endsWith('/models'))?.auth;
      report.settings = (await import('node:fs')).readFileSync(join(userData, 'settings.json'), 'utf8');
      const secretFile = (await import('node:fs')).readFileSync(join(localData, 'Aigent Desktop', 'secrets.bin'));
      report.secretEncrypted = !secretFile.toString('latin1').includes('sk-smoke');
    }
  }
} catch (error) {
  report.error = String(error.stack ?? error);
} finally {
  child.kill();
  server.close();
  report.log = log.slice(-1500);
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}
