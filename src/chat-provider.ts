import { ApiClient } from './api';
import { newTurn, runAgent } from './agent';
import { validateImages } from './images';
import { McpRegistry, validateServers } from './mcp';
import { DEFAULTS, SettingsService, validateSettings } from './settings';
import { ApprovalManager, redactArguments } from './approvals';
import { createSession, forkSession, sameWorkspace, SessionStore, SessionSummary, sessionWorkspace } from './store';
import { errorText, JsonRecord, Session, sessionUsage, ToolOption } from './types';
import { safeLinkUrl } from './links';
import { resolveFileReference } from './open-file';
import { reviewerApiKey, reviewTool } from './reviewer';
import { BuiltinToolRegistry } from './builtin-tools';
import { FILE_TOOL_DEFINITIONS, FileToolRegistry } from './file-tools/registry';
import { CompositeToolRegistry, SelectedToolRegistry, validateToolSelection } from './tools';
import type { ShellSessions } from './shell';
import type { ChatHost, ConfigurationChange, Disposable } from './host';
import { readWorkspaceInstructions } from './instructions';
import { FileChanges, type FileChange } from './file-changes';
import { profileSecretKey, selectedProfile, settingsForChat, turnModelConfig } from './profiles';

/** Owns a loaded chat and its generation independently of the selected sidebar chat. */
interface ChatRuntime {
  session: Session;
  controller?: AbortController;
  registry?: SelectedToolRegistry;
  discoveryRequestId?: string;
  discoveryController?: AbortController;
  discoveryRun?: Promise<void>;
  run?: Promise<void>;
  serverStatus: Record<string, string>;
  timer?: ReturnType<typeof setTimeout>;
  lastSaveError?: string;
  unread: boolean;
  activity?: { key: string; startedAt: number; text: string };
  changes?: Promise<FileChanges>;
  changesError?: string;
}

/** Stands in for Bash shells on hosts that offer none; Bash is then reported unavailable and never acquires. */
const NO_SHELLS: ShellSessions = {
  acquire: async () => { throw new Error('Bash is not available in this app.'); },
  reset: () => false, resetAll: () => undefined, dispose: () => undefined,
  onDidLoseState: () => ({ dispose: () => undefined })
};

/**
 * Runs the chat for one workspace: it keeps chats and their agent runs, answers the chat UI's
 * messages, and enforces tool permissions. Everything outside the core comes from the {@link ChatHost}.
 * Call {@link attach} once to start receiving UI messages, and {@link shutdown} before the host closes.
 */
export class ChatProvider implements Disposable {
  private store: SessionStore;
  private session?: Session;
  private sessions: SessionSummary[] = [];
  private chats = new Map<string, ChatRuntime>();
  private initialised: Promise<void>;
  private actions: Promise<void> = Promise.resolve();
  private closing = false;
  private settingsPending = false;
  private uiReady = false;
  private approvals: ApprovalManager;
  private terminals: ShellSessions;
  private notifiedApprovals = new Set<string>();
  private subscriptions: Disposable[] = [];
  readonly settings: SettingsService;
  constructor(private host: ChatHost) {
    this.settings = new SettingsService(host.configuration, { workspaceFolder: host.workspaceFolder, bashSupported: !!host.shells });
    this.approvals = new ApprovalManager(() => this.settings.readAuthorizationState(), cards => {
      if (!cards.length) this.notifiedApprovals.clear();
      this.post({ type: 'approvals', cards: cards.map(card => ({ ...card, redactedArguments: redactArguments(card.arguments) })) });
      this.publishActivity();
      for (const card of cards) {
        if (this.notifiedApprovals.has(card.id)) continue;
        this.notifiedApprovals.add(card.id);
        const title = this.chats.get(card.chatId)?.session.title ?? 'Chat';
        void this.host.dialogs.notify(`Aigent needs approval in ${title}: ${card.serverId}${card.toolName ? `/${card.toolName}` : ' server startup'}`, 'Review')
          .then(action => {
            if (action === 'Review') void this.enqueue(async () => {
              if (!this.chats.has(card.chatId)) return;
              await this.selectChat(card.chatId); await this.open();
            }).catch(() => undefined);
          });
      }
    }, (chatId, turnId) => {
      const chat = this.chats.get(chatId);
      if (chat?.session.turns.at(-1)?.id === turnId) chat.controller?.abort();
    }, host.globalState.get<string[]>('acceptedMcpConfigurations') ?? [],
    async fingerprints => { await host.globalState.update('acceptedMcpConfigurations', fingerprints); });
    this.terminals = host.shells ?? NO_SHELLS;

    // A chat whose shell was discarded loses the grants made for that shell, and the user is told.
    this.subscriptions.push(this.terminals.onDidLoseState((chatId, text) => {
      this.approvals.revoke(chatId);
      this.post({ type: 'notice', sessionId: chatId, text });
    }));
    this.store = new SessionStore(host.sessionsPath);
    this.initialised = this.initialise();
  }

  /** Starts receiving chat UI messages and settings changes. Errors from a message are reported back to the UI. */
  attach(): void {
    this.subscriptions.push(
      this.host.ui.onMessage(message => {
        void this.handle(message).catch(error => this.post(message.type === 'saveSettings'
          ? { type: 'settingsSaveFailed', revision: message.revision, text: errorText(error) }
          : { type: 'notice', sessionId: message.sessionId, error: true, text: errorText(error) }));
      }),
      this.host.onDidChangeConfiguration(change => this.configurationChanged(change))
    );
  }

  /** Marks the UI as reloaded; the UI sends `ready` again before it receives any state. */
  uiReloaded(): void { this.uiReady = false; }

  private async initialise(): Promise<void> {
    this.sessions = await this.store.list();

    // Restore this workspace's last chat; another workspace's chat would carry that workspace's instructions.
    const last = this.host.workspaceState.get<string>('activeSession');
    if (last && this.sessions.some(session => session.id === last)) {
      try { this.session = await this.store.load(last); } catch { /* Open a fresh session below. */ }
    }
    if (!this.session) {
      this.session = await this.createWorkspaceSession();
      await this.store.save(this.session);
    }

    const bindProfile = this.session.modelProfileId === undefined;
    this.remember(this.session);
    if (bindProfile) await this.store.save(this.session);
    await this.host.workspaceState.update('activeSession', this.session.id);
  }

  /** Resolves a reviewer credential independently of whichever profile is active in a chat. */
  private reviewerSecretKey(endpointUrl: string): string {
    return profileSecretKey({ credentialId: 'reviewer', endpointUrl }).replace('aigent.profile.', 'aigent.reviewer.');
  }

  /** Opens a chat with the current defaults, keeping its live choices independent of other chats. */
  private remember(session: Session): ChatRuntime {
    const settings = this.settings.read();
    session.modelProfileId ??= settings.defaultProfileId;
    this.approvals.setMode(session.id, settings.permissionMode);

    const chat: ChatRuntime = { session, serverStatus: {}, unread: false };
    this.chats.set(session.id, chat);
    return chat;
  }

  /** Restores the selected chat's originals and publishes committed built-in file changes. */
  private changesFor(chat: ChatRuntime): Promise<FileChanges> | undefined {
    const workspace = chat.session.fileChangesWorkspace ?? this.host.workspaceFolder;
    return chat.changes ??= FileChanges.create(workspace, this.host.changesPath, chat.session.id, async () => {
      chat.session.fileChangesWorkspace = workspace;
      const changes = await chat.changes!;
      this.post({ type: 'fileChanges', sessionId: chat.session.id, files: await changes.list() });
    });
  }

  /** Keeps chat usable when saved originals cannot be read and reports the storage error once. */
  private async fileChangesState(chat: ChatRuntime): Promise<FileChange[]> {
    try {
      const changes = await this.changesFor(chat);
      const files = await changes?.list() ?? [];
      chat.changesError = undefined;
      return files;
    } catch (error) {
      const text = `Could not load chat file changes: ${errorText(error)}`;
      if (chat.changesError !== text) this.post({ type: 'notice', sessionId: chat.session.id, error: true, text });
      chat.changesError = text;
      return [];
    }
  }

  /** Opens a read-only diff using host-owned file identities and the chat's immutable original. */
  private async openFileDiff(chatId: string, id: unknown): Promise<void> {
    const chat = this.chats.get(chatId);
    if (!chat || typeof id !== 'string') return;
    const changes = await this.changesFor(chat);
    if (!changes) return;
    const target = await changes.target(id);
    await this.host.viewer.openDiff(`${target.name} (Chat original ↔ Current)`,
      async () => (await changes.original(id)).toString('utf8'), target.path);
  }

  /** Serializes short user actions while agent runs continue independently. */
  private enqueue(action: () => Promise<void>): Promise<void> {
    if (this.closing) return Promise.resolve();
    const operation = this.actions.then(action);
    this.actions = operation.catch(() => undefined);
    return operation;
  }

  /**
   * Lists chat history for the chat page, newest first, with live activity for chats open in memory.
   * When other workspaces' chats are hidden, the selected chat, running chats, and chats whose
   * folder is unknown stay listed so no visible or active conversation disappears.
   */
  private summaries(): JsonRecord[] {
    const summaries = new Map<string, SessionSummary>(this.sessions.map(session => [session.id, session]));
    for (const { session } of this.chats.values()) {
      summaries.set(session.id, { id: session.id, title: session.title, createdAt: session.createdAt,
        updatedAt: session.updatedAt, forkedFrom: session.forkedFrom, workspace: sessionWorkspace(session) });
    }

    // Optionally keep only chats that belong to the current main workspace folder.
    const showOthers = this.host.configuration.get<boolean>('showOtherWorkspaceChats', false);
    const current: string | undefined = this.host.workspaceFolder;
    const listed = [...summaries.values()].filter(session => showOthers || !session.workspace
      || session.id === this.session?.id || !!this.chats.get(session.id)?.controller
      || (current !== undefined && sameWorkspace(session.workspace, current)));

    return listed.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(session => {
      const chat = this.chats.get(session.id);
      return { ...session, running: !!chat?.controller,
        awaitingApproval: this.approvals.cards.some(card => card.chatId === session.id),
        unread: chat?.unread ?? false,
        stepStartedAt: chat?.controller ? chat.activity?.startedAt : undefined,
        activityText: chat?.controller ? chat.activity?.text : undefined };
    });
  }

  private publishActivity(): void {
    this.post({ type: 'chatActivity', sessions: this.summaries(), anyRunning: this.anyRunning() });
  }

  private anyRunning(): boolean { return [...this.chats.values()].some(chat => !!chat.controller); }

  /** Reuses a live chat in memory; loading its checkpoint would mark it interrupted. */
  private async selectChat(id: string): Promise<void> {
    let chat = this.chats.get(id);
    if (!chat) {
      const session = await this.store.load(id), bindProfile = session.modelProfileId === undefined;
      chat = this.remember(session);

      // Bind older chats once so later changes to the new-chat default cannot move their selection.
      if (bindProfile) await this.store.save(session);
    }
    this.session = chat.session; chat.unread = false;
    await this.host.workspaceState.update('activeSession', id);
    await this.sendState();
  }
  async open(): Promise<void> { await this.host.ui.reveal(); }
  async openSettings(): Promise<void> {
    this.settingsPending = true;
    await this.open();
    if (this.uiReady) { this.post({ type: 'showSettings' }); this.settingsPending = false; }
  }
  private post(message: JsonRecord): void { this.host.ui.post(message); }
  /**
   * Reacts to edited settings, from the settings form or from an external edit of a settings file.
   * Changes that can affect tools cancel discovery, reset shells, and invalidate approvals; display-only
   * changes and the remembered approval mode just refresh the UI. A refresh that fails is shown as a notice.
   */
  configurationChanged(event?: ConfigurationChange): void {
    const refresh = () => void this.sendState().catch(error =>
      this.post({ type: 'notice', error: true, text: `Could not apply the changed settings: ${errorText(error)}` }));

    // Updating the default mode or display preferences cannot revoke chats' grants, reviews, or shells.
    const preserving = ['permissionMode', 'theme', 'expandDetails','collapseDetailsOnComplete', 'showOtherWorkspaceChats'];
    const onlyPreserving = event !== undefined && preserving.some(key => event.affects(key))
      && !Object.keys(DEFAULTS).some(key => !preserving.includes(key) && event.affects(key))
      && !event.affects('bash');
    if (onlyPreserving) { refresh(); return; }

    for (const chat of this.chats.values()) {
      chat.discoveryRequestId = undefined;
      chat.discoveryController?.abort();
    }
    this.terminals.resetAll();
    this.approvals.invalidate();
    refresh();
  }
  /**
   * Resets the selected chat's Bash shell and revokes its temporary grants. Losing a running shell is
   * announced by the shell sessions' own notice; with no running shell, a notice says so instead.
   */
  async resetTerminal(chatId?: string): Promise<void> {
    await this.initialised;
    chatId ??= this.session!.id;
    if (!this.chats.has(chatId)) return;

    const lost = this.terminals.reset(chatId);
    this.approvals.revoke(chatId);
    if (!lost) this.post({ type: 'notice', sessionId: chatId, text: 'This chat has no running Bash shell. The next authorized call starts a fresh one.' });
    await this.sendState();
  }
  async reviewGrants(chatId?: string): Promise<void> {
    await this.initialised;
    chatId ??= this.session!.id;
    const grants = this.approvals.listGrants(chatId);
    const items = grants.map(grant => `${grant.serverId}/${grant.toolName}: ${JSON.stringify(redactArguments(grant.arguments))}`);
    const choice = await this.host.dialogs.quickPick(['Revoke all chat grants', ...items].map(label => ({ label })), {
      title: `Exact grants for this chat (${grants.length})`, placeHolder: 'Select Revoke all chat grants to remove temporary authorization.'
    });
    if (choice?.label === 'Revoke all chat grants') this.approvals.revoke(chatId);
  }
  async sendState(): Promise<void> {
    await this.initialised;
    if (!this.session) return;
    const settings = this.settings.read();
    const authorization = this.settings.readAuthorizationState();
    const chat = this.session && this.chats.get(this.session.id);
    if (!chat) return;
    const activeProfile = selectedProfile(settings, chat.session);
    const effective = settingsForChat(settings, chat.session);
    const profileKeys = Object.fromEntries(await Promise.all(settings.modelProfiles.map(async profile =>
      [profile.id, !!await this.host.secrets.get(profileSecretKey(profile))])));
    let reviewerKey: string | undefined;
    try { reviewerKey = await this.host.secrets.get(this.reviewerSecretKey(this.settings.readReviewer().endpointUrl)); }
    catch { /* Invalid reviewer routing must not prevent ordinary chat. */ }
    const fileChanges = await this.fileChangesState(chat);
    this.post({ type: 'state', session: publicSession(chat.session), sessions: this.summaries(),
      fileChanges,
      settings, activeProfileId: activeProfile.id, activeEffort: effective.reasoningEffort, profileKeys,
      version: this.host.version, apiKeySet: profileKeys[activeProfile.id],
      reviewerApiKeySet: !!reviewerKey,
      running: !!chat.controller, anyRunning: this.anyRunning(), serverStatus: chat.serverStatus, trusted: true,
      toolCount: chat.registry?.definitions.length ?? (authorization.diagnostics ? 0
        : (this.settings.readBashAvailability().source ? 1 : 0) + (authorization.builtins?.has('files') ? FILE_TOOL_DEFINITIONS.length : 0)),
      bashStatus: authorization.diagnostics ? 'Unavailable: invalid tool configuration.' : this.settings.readBashAvailability().status,
      shellNotice: 'Bash shell state persists only while this chat remains open in this app window. Reopened chats and forks start fresh.',
      approvalCards: this.approvals.cards.map(card => ({ ...card, redactedArguments: redactArguments(card.arguments) })),
      permissionMode: this.approvals.mode(chat.session.id, settings.permissionMode),
      permissionContext: authorization.workspace, permissionDiagnostics: authorization.diagnostics,
      permissionLayers: authorization.layers });
  }
  private async persist(chat: ChatRuntime): Promise<void> {
    chat.session.updatedAt = new Date().toISOString();
    try {
      await this.store.save(chat.session);
      chat.lastSaveError = undefined;
    } catch (error) {
      const text = `Could not save chat: ${errorText(error)}`;
      if (text !== chat.lastSaveError) this.post({ type: 'notice', sessionId: chat.session.id, error: true, text });
      chat.lastSaveError = text;
      throw error;
    }
  }
  private changed(chat: ChatRuntime, checkpoint = true): void {
    this.updateActivity(chat);
    if (checkpoint) void this.persist(chat).catch(() => undefined);
    if (chat.session.id !== this.session?.id) chat.unread = true;
    if (chat.timer) return;
    chat.timer = setTimeout(() => {
      chat.timer = undefined;
      const turn = chat.session.turns.at(-1);
      if (turn) {
        this.post({ type: 'turnUpdate', sessionId: chat.session.id,
          turn: { id: turn.id, parts: turn.parts, usage: turn.usage, lastUsage: turn.lastUsage, status: turn.status, activity: turn.activity },
          usage: sessionUsage(chat.session) });
      }
      this.publishActivity();
    }, 120);
  }
  /** Tracks the current response or tool stage so background chats expose a live preview and elapsed time. */
  private updateActivity(chat: ChatRuntime): void {
    const turn = chat.session.turns.at(-1);
    if (!turn) return;

    // Queued tools must not hide the tool that is currently executing or waiting for approval.
    const parts = [...turn.parts].reverse();
    const part = parts.find(part => part.kind === 'tool' && ['running', 'awaiting_approval'].includes(part.status))
      ?? parts.find(part => part.kind !== 'tool' || part.status !== 'queued') ?? parts[0];
    const key = `${turn.id}:${part?.id ?? 'waiting'}:${part?.kind === 'tool' ? part.status : ''}`;
    const text = part?.kind === 'tool' ? part.result || `${part.name}: ${part.arguments}`
      : part?.text || 'Waiting for model';

    // Keep the tail of streamed output visible without sending full tool results in every summary.
    chat.activity = { key, startedAt: chat.activity?.key === key ? chat.activity.startedAt : Date.now(),
      text: text.slice(-200).replace(/\s+/g, ' ').trim() };
  }
  private assertIdle(): void { if (this.anyRunning()) throw new Error('Stop all running chats before changing settings or credentials.'); }
  async newChat(): Promise<void> {
    await this.initialised;
    await this.enqueue(() => this.createChat());
  }
  /** Creates a chat with a snapshot of the workspace folder's agent instructions. */
  private async createWorkspaceSession(): Promise<Session> {
    const session = createSession();
    session.modelProfileId = this.settings.read().defaultProfileId;
    session.workspace = this.host.workspaceFolder;
    try {
      session.workspaceInstructions = await readWorkspaceInstructions(this.host.workspaceFolder);
    } catch (error) {
      // Keep chat available while making unreadable project guidance visible to the user.
      this.host.dialogs.warn(`Could not load workspace agents.md: ${errorText(error)}`);
    }

    return session;
  }
  private async createChat(): Promise<void> {
    const chat = this.remember(await this.createWorkspaceSession());
    await this.persist(chat);
    await this.selectChat(chat.session.id); await this.open();
    this.post({ type: 'draft', sessionId: chat.session.id, text: '', images: [] });
  }
  async setApiKey(reviewer = false): Promise<void> {
    await this.initialised;
    await this.enqueue(() => this.editApiKey(reviewer));
  }
  private async editApiKey(reviewer = false, profileId?: string): Promise<void> {
    this.assertIdle();
    const settings = this.settings.read();
    const profile = profileId === undefined ? selectedProfile(settings, this.session)
      : settings.modelProfiles.find(profile => profile.id === profileId);
    if (!profile) throw new Error('Model profile no longer exists.');
    const key = reviewer ? this.reviewerSecretKey(this.settings.readReviewer().endpointUrl) : profileSecretKey(profile);
    const value = await this.host.dialogs.inputBox({ title: reviewer ? 'Aigent reviewer API key' : `Aigent API key: ${profile.name}`, prompt: 'Saved securely for this endpoint. Leave blank to remove the key (for local endpoints).', password: true });
    if (value === undefined) return;
    this.assertIdle();
    if (value.trim()) await this.host.secrets.store(key, value.trim());
    else await this.host.secrets.delete(key);
    this.approvals.invalidate();
    await this.sendState();
    this.post({ type: 'notice', text: value.trim() ? 'API key saved securely.' : 'API key removed.' });
  }

  /** Discovers selectable built-ins and MCP tools under their normal authorization rules. */
  private async discoverTools(chat: ChatRuntime, requestId: string): Promise<void> {
    chat.discoveryRequestId = requestId;
    chat.discoveryController?.abort();
    await chat.discoveryRun;
    if (chat.discoveryRequestId !== requestId || this.closing || !this.chats.has(chat.session.id)) return;
    if (chat.controller) {
      this.post({ type: 'toolCatalog', sessionId: chat.session.id, requestId, catalog: [],
        statuses: { discovery: 'Wait for this turn to finish before discovering commands.' } });
      return;
    }

    const controller = chat.discoveryController = new AbortController();
    const statuses: Record<string, string> = {};

    chat.discoveryRun = (async () => {
      let catalog: ToolOption[] = [];
      let mcp: McpRegistry | undefined;
      let files: FileToolRegistry | undefined;
      try {
        const settings = this.settings.read();
        const authorizer = this.approvals.forTurn(chat.session.id, 'tool-picker', () => this.settings.read().permissionMode);
        mcp = new McpRegistry(settings.requestTimeoutSeconds * 1000,
          async name => this.host.secrets.get(`aigent.mcp.${name}`), this.host.workspaceFolder,
          authorizer, this.settings.workspaceContext());

        const authorization = this.settings.readAuthorizationState();
        if (authorization.diagnostics) throw new Error(authorization.diagnostics);
        const builtins = new BuiltinToolRegistry(this.terminals, chat.session.id, chat.session.title,
          settings.requestTimeoutSeconds * 1000, () => this.settings.readBashAvailability(), authorizer);
        files = new FileToolRegistry(this.host.workspaceFolder, authorizer, settings.requestTimeoutSeconds * 1000,
          undefined, this.host.ripgrepPath());
        const registries = [builtins, files];
        catalog = new CompositeToolRegistry(registries).catalog;

        // Discovery uses the same startup acceptance checks as a model turn.
        await mcp.connect(settings.mcpServers, controller.signal, (id, status) => {
          statuses[id] = status;
          this.post({ type: 'toolCatalogStatus', sessionId: chat.session.id, requestId, statuses });
        });
        catalog = new CompositeToolRegistry([...registries, mcp]).catalog;
      } catch (error) {
        statuses.discovery = controller.signal.aborted ? 'Tool discovery cancelled.' : errorText(error);
      } finally {
        await mcp?.close();
        await files?.close();
        if (chat.discoveryController === controller) chat.discoveryController = undefined;
        this.post({ type: 'toolCatalog', sessionId: chat.session.id, requestId, catalog, statuses });
      }
    })();
    await chat.discoveryRun;
  }

  private async handle(message: JsonRecord): Promise<void> {
    if (!message || typeof message.type !== 'string') return;
    await this.initialised;
    if (message.type === 'ready') {
      this.uiReady = true;
      await this.sendState();
      if (this.settingsPending) { this.post({ type: 'showSettings' }); this.settingsPending = false; }
      return;
    }
    // Explicit identities keep delayed controls attached to their originating chat.
    const chatId = typeof message.sessionId === 'string' ? message.sessionId : this.session!.id;
    if (message.type === 'stop') {
      const chat = this.chats.get(chatId);
      if (chat) {
        chat.discoveryRequestId = undefined;
        chat.controller?.abort(); chat.discoveryController?.abort();
      }
      return;
    }
    if (message.type === 'discoverTools') {
      const chat = this.chats.get(chatId);
      if (chat && typeof message.requestId === 'string') await this.discoverTools(chat, message.requestId);
      return;
    }
    if (message.type === 'cancelToolDiscovery') {
      const chat = this.chats.get(chatId);
      if (chat) { chat.discoveryRequestId = undefined; chat.discoveryController?.abort(); }
      return;
    }
    if (message.type === 'turnTools') {
      const chat = this.chats.get(chatId);
      const turn = chat?.session.turns.at(-1);
      if (!chat?.controller || !turn || turn.id !== message.turnId || turn.status !== 'running') return;

      // Changing a live turn's selection also cancels excluded approval waits and tool executions.
      turn.enabledTools = validateToolSelection(message.enabledTools);
      chat.registry?.setSelection(turn.enabledTools);
      await this.persist(chat);
      await this.sendState();
      return;
    }
    if (message.type === 'resetTerminal') {
      if (typeof message.sessionId !== 'string' || Object.keys(message).some(key => !['type', 'sessionId'].includes(key))) return;
      await this.resetTerminal(chatId);
      return;
    }
    // Control messages must stay available while generation is awaiting a human decision.
    if (message.type === 'approvalReply') {
      if (Object.keys(message).some(key => !['type', 'sessionId', 'id', 'decision'].includes(key))) return;
      this.approvals.reply(chatId, message.id, message.decision);
      return;
    }
    if (message.type === 'permissionMode') {
      if (message.mode === 'normal' || message.mode === 'auto' || message.mode === 'always') {
        if (!this.chats.has(chatId)) return;
        const mode = message.mode;
        this.approvals.setMode(chatId, mode);

        // Remember reviewer-backed or manual approval without persisting blanket approval.
        if (mode !== 'always') await this.enqueue(() => this.settings.savePermissionMode(mode));
        await this.sendState();
      }
      return;
    }
    if (message.type === 'revokePermissions') { await this.reviewGrants(chatId); return; }
    if (message.type === 'openFile') {
      const file = await resolveFileReference({ path: message.path, line: message.line, column: message.column }, this.host.workspaceFolder);
      await this.host.viewer.openFile(file.path, file.line, file.column);
      return;
    }
    if (message.type === 'openFileDiff') {
      if (Object.keys(message).some(key => !['type', 'sessionId', 'id'].includes(key))) return;
      await this.openFileDiff(chatId, message.id);
      return;
    }
    if (message.type === 'openLink') {
      const url = safeLinkUrl(message.url);
      if (!url) throw new Error('Only HTTP, HTTPS, and email links can be opened.');
      await this.host.openExternal(url);
      return;
    }
    if (message.type === 'saveSettings') {
      await this.enqueue(async () => {
        this.assertIdle(); await this.settings.save(message.settings);
        await this.approvals.acceptConfigurations(validateServers(this.settings.read().mcpServers));
        this.approvals.invalidate(); await this.sendState();
        this.post({ type: 'settingsSaved', revision: message.revision });
      });
      return;
    }
    await this.enqueue(async () => {
      switch (message.type) {
        case 'modelSelection': {
          const chat = this.chats.get(chatId);
          if (!chat) throw new Error('Chat is no longer open.');
          if (chat.controller) throw new Error('Stop this chat’s generation before changing its model or effort.');
          const settings = this.settings.read();
          const profile = settings.modelProfiles.find(profile => profile.id === message.profileId);
          if (!profile) throw new Error('Select an existing model profile.');
          const effort = message.effort;
          if (effort !== undefined && effort !== 'off' && !profile.supportedReasoningEfforts.includes(effort)) throw new Error('Select an effort supported by this model profile.');

          // Persist the choice without changing other chats or their running turns.
          chat.session.modelProfileId = profile.id;
          if (effort !== undefined) chat.session.reasoningEfforts = { ...chat.session.reasoningEfforts, [profile.id]: effort };
          await this.persist(chat);
          await this.sendState();
          break;
        }
        case 'send': {
          const chat = this.chats.get(chatId);
          if (!chat) throw new Error('Chat is no longer open.');
          if (chat.controller) throw new Error('Stop this chat’s current generation before sending another message.');
          chat.discoveryRequestId = undefined;
          chat.discoveryController?.abort();
          await chat.discoveryRun;
          const session = chat.session;
          const text = typeof message.text === 'string' ? message.text : '';
          if (text.length > 1000000) throw new Error('Message is too long.');
          const images = validateImages(message.images ?? []);
          const enabledTools = validateToolSelection(message.enabledTools);
          if (!text.trim() && !images.length) return;
          const configuration = validateSettings(this.settings.read(), false);
          const profile = selectedProfile(configuration, session);
          const settings = settingsForChat(configuration, session);
          const apiKey = await this.host.secrets.get(profileSecretKey(profile)) ?? '';
          if (!apiKey && new URL(settings.endpointUrl).hostname === 'api.openai.com') throw new Error('Set your OpenAI API key in Settings first.');
          const turn = newTurn(text, images);
          turn.modelConfig = turnModelConfig(profile, settings.reasoningEffort);
          turn.enabledTools = enabledTools;
          session.turns.push(turn);
          if (session.turns.length === 1) session.title = text.trim().replace(/\s+/g, ' ').slice(0, 80) || images[0]!.name;
          try { await this.persist(chat); } catch (error) { session.turns.pop(); throw error; }
          const controller = chat.controller = new AbortController();
          this.updateActivity(chat);
          chat.serverStatus = {};
          const authorizer = this.approvals.forTurn(session.id, turn.id, () => this.settings.read().permissionMode, async (request, signal, onProgress) => {
            const reviewer = this.settings.readReviewer();
            const defaultProfile = selectedProfile(this.settings.read());
            const defaultKey = await this.host.secrets.get(profileSecretKey(defaultProfile)) ?? '';
            const key = reviewerApiKey(reviewer, defaultProfile.endpointUrl, defaultKey,
              await this.host.secrets.get(this.reviewerSecretKey(reviewer.endpointUrl)));
            return reviewTool(reviewer, key, {
              userRequests: session.turns.map(item => ({ text: item.text, imageCount: item.images.length })),
              workspace: this.host.workspaceFolder
            }, request, signal, fetch, onProgress);
          });
          const mcp = new McpRegistry(settings.requestTimeoutSeconds * 1000,
            async name => this.host.secrets.get(`aigent.mcp.${name}`), this.host.workspaceFolder,
            authorizer, this.settings.workspaceContext());
          const builtins = new BuiltinToolRegistry(this.terminals, session.id, session.title,
            settings.requestTimeoutSeconds * 1000, () => this.settings.readAuthorizationState().diagnostics
              ? { status: 'Unavailable: invalid tool configuration.' } : this.settings.readBashAvailability(), authorizer);
          const files = !this.settings.readAuthorizationState().diagnostics
            ? new FileToolRegistry(this.host.workspaceFolder, authorizer, settings.requestTimeoutSeconds * 1000,
              { beforeReplace: async (target, original) => {
                const changes = await this.changesFor(chat);
                if (!changes) throw new Error('Open a workspace folder to track file changes.');
                await changes.beforeReplace(target, original);
              }, afterReplace: async target => { await (await this.changesFor(chat))?.afterReplace(target); } },
              this.host.ripgrepPath()) : undefined;
          const toolRegistries = () => [builtins, ...(files ? [files] : []), mcp];
          chat.registry = new SelectedToolRegistry(new CompositeToolRegistry(toolRegistries()), turn.enabledTools);
          turn.availableTools = chat.registry.catalog;
          await this.sendState();
          this.post({ type: 'draft', sessionId: session.id, text: '', images: [] });
          chat.run = (async () => {
            try {
              const diagnostics = this.settings.readAuthorizationState().diagnostics;
              if (diagnostics) {
                chat.serverStatus.permissions = `Tools disabled: ${diagnostics}`;
              } else if (turn.enabledTools === undefined
                || turn.enabledTools.some(name => !['bash', ...FILE_TOOL_DEFINITIONS.map(tool => tool.name)].includes(name))) {
                await mcp.connect(settings.mcpServers, controller.signal, (id, status) => {
                  chat.serverStatus[id] = status;
                  const selected = new SelectedToolRegistry(new CompositeToolRegistry(toolRegistries()), turn.enabledTools);
                  this.post({ type: 'serverStatus', sessionId: session.id, serverStatus: chat.serverStatus, toolCount: selected.definitions.length });
                });
              }
              const registry = chat.registry = new SelectedToolRegistry(new CompositeToolRegistry(toolRegistries()), turn.enabledTools);
              turn.availableTools = registry.catalog;
              await this.sendState();
              await runAgent(session, turn, new ApiClient(settings, apiKey), registry,
                settings.maxIterations, controller.signal, checkpoint => this.changed(chat, checkpoint), settings.maxToolResultChars);
            } catch (error) {
              turn.assistantCreatedAt ??= new Date().toISOString();
              turn.status = controller.signal.aborted ? 'stopped' : 'error';
              turn.parts.push({ id: turn.id + '-error', kind: 'error', text: controller.signal.aborted ? 'Generation stopped.' : errorText(error) });
            } finally {
              if (chat.timer) { clearTimeout(chat.timer); chat.timer = undefined; }
              try { await Promise.all([mcp.close(), files?.close()]); }
              finally {
                await this.persist(chat).catch(() => undefined);
                chat.controller = undefined; chat.registry = undefined;
                if (this.session?.id !== session.id) chat.unread = true;
                this.publishActivity();
                if (this.session?.id === session.id) await this.sendState();
              }
            }
          })();
          void chat.run.catch(error => this.post({ type: 'notice', sessionId: session.id, error: true, text: errorText(error) }));
          return;
        }
        case 'newChat': await this.createChat(); break;
        case 'closeChat': {
          const chat = this.chats.get(chatId);
          if (!chat) break;
          chat.controller?.abort();
          chat.discoveryRequestId = undefined;
          chat.discoveryController?.abort();
          this.terminals.reset(chatId);
          this.approvals.closeChat(chatId);
          await chat.run;
          await chat.discoveryRun;
          await this.persist(chat);
          this.chats.delete(chatId);
          if (this.session?.id === chatId) await this.createChat();
          else await this.sendState();
          break;
        }
        case 'openSession':
          await this.selectChat(message.id); break;
        case 'fork': {
          const source = this.chats.get(chatId);
          if (!source || source.controller) throw new Error('Wait for this chat to finish before forking it.');
          const { session, draft } = forkSession(source.session, message.turnId);
          const chat = this.remember(session);
          await this.persist(chat); await this.selectChat(session.id);

          // Marking the draft as a fork tells the page to adopt the forked turn's tool selection.
          this.post({ type: 'draft', sessionId: session.id, forked: true, ...draft }); break;
        }
        case 'renameSession': {
          const chat = this.chats.get(chatId);
          if (!chat) throw new Error('Chat is no longer open.');
          const title = await this.host.dialogs.inputBox({ title: 'Rename chat', value: chat.session.title });
          if (title?.trim()) { chat.session.title = title.trim().slice(0, 120); await this.persist(chat); await this.sendState(); }
          break;
        }
        case 'deleteSession': {
          const selected = this.summaries().find(session => session.id === message.id);
          if (!selected) throw new Error('Chat not found.');
          if (this.chats.get(selected.id)?.controller) throw new Error('Stop this chat before deleting it.');
          if (!await this.host.dialogs.confirm(`Delete “${selected.title}”?`, 'Delete')) break;
          await this.store.delete(selected.id);
          this.approvals.closeChat(selected.id);
          this.terminals.reset(selected.id);
          this.chats.delete(selected.id);
          this.sessions = this.sessions.filter(session => session.id !== selected.id);
          this.post({ type: 'chatDeleted', sessionId: selected.id });

          // Leaving the deleted chat opens the most recent listed chat, or a new one when none remain.
          if (this.session!.id !== selected.id) { await this.sendState(); break; }
          const next = this.summaries().find(session => session.id !== selected.id);
          if (next) await this.selectChat(String(next.id));
          else await this.createChat();
          break;
        }
        case 'setApiKey':
          if (message.profileId !== undefined && typeof message.profileId !== 'string') throw new Error('Invalid model profile.');
          await this.editApiKey(false, message.profileId); break;
        case 'setReviewerApiKey': await this.editApiKey(true); break;
        case 'setMcpSecret': {
          this.assertIdle();
          const name = await this.host.dialogs.inputBox({ title: 'MCP secret name', prompt: 'Use this name as ${secret:NAME} in MCP env or headers.',
            validate: value => /^[A-Za-z0-9_.-]+$/.test(value) ? undefined : 'Use letters, numbers, dots, underscores, or hyphens.' });
          if (!name) break;
          const value = await this.host.dialogs.inputBox({ title: `MCP secret: ${name}`, password: true, prompt: 'Leave blank to remove this secret.' });
          if (value === undefined) break;
          if (value) await this.host.secrets.store(`aigent.mcp.${name}`, value);
          else await this.host.secrets.delete(`aigent.mcp.${name}`);
          this.approvals.invalidate();
          this.post({ type: 'notice', text: `MCP secret “${name}” ${value ? 'saved' : 'removed'}.` }); break;
        }
      }
    });
  }
  async shutdown(): Promise<void> {
    this.closing = true;
    for (const chat of this.chats.values()) { chat.controller?.abort(); chat.discoveryController?.abort(); }
    await this.actions;
    // An action already in flight may have started another run before it completed.
    for (const chat of this.chats.values()) { chat.controller?.abort(); chat.discoveryController?.abort(); }
    this.approvals.dispose();
    this.terminals.dispose();
    this.subscriptions.forEach(subscription => subscription.dispose());
    await Promise.allSettled([...this.chats.values()].flatMap(chat => [chat.run, chat.discoveryRun]));
    for (const chat of this.chats.values()) if (chat.timer) clearTimeout(chat.timer);
  }
  dispose(): void {
    this.closing = true;
    this.subscriptions.forEach(subscription => subscription.dispose());
    for (const chat of this.chats.values()) {
      chat.controller?.abort();
      chat.discoveryController?.abort();
      if (chat.timer) clearTimeout(chat.timer);
    }
    this.approvals.dispose();
    this.terminals.dispose();
  }
}
function publicSession(session: Session): JsonRecord {
  return { id: session.id, title: session.title, createdAt: session.createdAt, updatedAt: session.updatedAt,
    modelProfileId: session.modelProfileId, reasoningEfforts: session.reasoningEfforts,
    forkedFrom: session.forkedFrom, workspaceInstructions: session.workspaceInstructions, usage: sessionUsage(session),
    turns: session.turns.map(({ context, ...turn }) => turn) };
}
