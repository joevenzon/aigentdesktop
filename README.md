# Aigent Desktop

A Windows desktop app for chatting with OpenAI-compatible models and running agents with built-in workspace file tools, permissions, and MCP servers.

## Develop

```
npm install
npm run compile      # bundles dist/main.js, the preloads, dist/app.js, and the viewer in dist/viewer/
npm start            # compile, then run the app (welcome window)
npx electron . --folder <path>   # open a folder directly
npm test             # type-check and run the Node tests
```

`scripts/smoke.mjs` launches the built app against an isolated data folder and a fake model endpoint, drives it over the DevTools protocol, and saves screenshots.

## Package

```
npm run dist         # compile, then build release/Aigent-Desktop-Setup-<version>-x64.exe
npm run icon         # re-render build/icon.png from media/chat.svg (only when the artwork changes)
```

The installer is an assisted NSIS wizard that installs for the current user (no administrator rights), by default under `%LOCALAPPDATA%\Programs\Aigent Desktop`, lets the user choose the folder, and adds Start menu and desktop shortcuts. It is not code-signed, so Windows SmartScreen warns on first run. Uninstalling keeps chats, settings, and secrets. `release/win-unpacked/` holds the unpacked app, which runs without installing.

The package contains only `dist/` (without source maps), `media/`, `settings-schema.json`, and `package.json` in `app.asar`; everything else is bundled by esbuild. The one runtime dependency is ripgrep, whose `rg.exe` is unpacked to `resources/app.asar.unpacked/` so it can run. `LICENSE` and `THIRD_PARTY_NOTICES.txt` sit next to the executable. The app ID `com.aigent.desktop` is also the Windows AppUserModelID set at startup, so shortcuts and windows share a taskbar entry.

To smoke-test a build, pass the packaged executable instead of the project folder: `node scripts/smoke.mjs "release/win-unpacked/Aigent Desktop.exe" <outDir> chat`.

## Layout

- `src/` – the chat core (agent loop, model client, MCP, permissions, approvals, reviewer, file tools, change tracking, session store) plus the app pieces that do not depend on Electron: `settings.ts`, `settings-store.ts` (JSON files), `secrets.ts`, `memento.ts`, `setup.ts`, `viewer-documents.ts` (what the viewer reads and its tab list).
- `src/chat-provider.ts` – runs the chat for one workspace; `src/host.ts` defines what the Electron side provides to it.
- `src/main/` – Electron only: `main.ts` (windows, menu, protocol, host wiring), `instances.ts` (one instance per folder), `dialogs.ts`, `viewer-pane.ts` (the file and diff viewer, shown as a pane on the right of the chat window), and the preloads.
- `media/` – the chat UI (`index.html`, `app.js`, `styles.css`) plus `theme.css`, the welcome window, the prompt window, and the viewer (`viewer.html`, `viewer.js`, `viewer.css`).
- `build/icon.png` – the app icon (256×256); `scripts/make-icon.mjs` renders it.
- `settings-schema.json` – setting schemas and defaults.

## Data

| What | Where |
| --- | --- |
| User settings | `%APPDATA%\Aigent Desktop\settings.json` |
| Workspace settings | `<workspace>\.aigent\settings.json` (created only when you save a value that the workspace already overrides) |
| Chats | `%APPDATA%\Aigent Desktop\sessions\` (shared by all workspaces) |
| Changed-file originals | `%APPDATA%\Aigent Desktop\changes\<chat id>\` |
| Recent folders, accepted MCP configurations | `%APPDATA%\Aigent Desktop\state.json` |
| Per-workspace state (last chat, window size, history and viewer pane widths, drafts) | `%APPDATA%\Aigent Desktop\workspaces\<hash>\state.json` |
| API keys and MCP secrets (DPAPI via Electron safeStorage) | `%LOCALAPPDATA%\Aigent Desktop\secrets.bin` |
