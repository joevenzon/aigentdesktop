/*
 * Chat page of a workspace window. It renders chats and settings and sends the user's commands
 * to the chat core in the main process through the `aigentChat` bridge. Credentials and all
 * network requests stay in the main process.
 */
import { markdownElement, fileTextElement } from './markdown';
import { safeLinkUrl } from '../src/links';
(() => {
  'use strict';
  const host = window.aigentChat;
  const $ = id => document.getElementById(id);
  const post = (type, fields = {}) => host.postMessage({ type, ...fields });
  const postChat = (type, fields = {}) => post(type, { sessionId: state?.session.id, ...fields });
  const saved = host.getState() || {};
  let historyExpanded = saved.historyExpanded !== false;

  // Pane widths in CSS pixels; the viewer slot is used only while the viewer shows a file.
  const SIDEBAR = { initial: 260, min: 180, max: 480 }, VIEWER = { initial: 640, min: 280 }, MAIN_MIN = 320;
  let sidebarWidth = Number.isFinite(saved.sidebarWidth) ? saved.sidebarWidth : SIDEBAR.initial;
  let viewerWidth = Number.isFinite(saved.viewerWidth) ? saved.viewerWidth : VIEWER.initial;
  const drafts = new Map(Object.entries(saved.drafts || {}));
  const deletedChats = new Set();
  if (saved.sessionId && !drafts.has(saved.sessionId)) drafts.set(saved.sessionId, { text: saved.draft || '', images: saved.images || [] });
  let state, page = 'chat', attachments = saved.images || [], submitting = false, settingsDirty = false;
  let settingsRevision = 0, settingsSaving = false, queuedSettings;

  // The composer's tool allowlist is shared by all chats and remembers the last choice made in the
  // picker or carried in by a fork; undefined means every tool, including ones discovered later.
  let selectedTools = Array.isArray(saved.lastEnabledTools) ? saved.lastEnabledTools : undefined, toolPicker;
  let profileDrafts = [], editingProfileId, selectionPending = false;

  // Settings form fields that edit the selected model profile rather than shared settings.
  const PROFILE_FIELDS = ['profileName', 'credentialId', 'endpointUrl', 'apiMode', 'model', 'maxContextTokens',
    'temperature', 'reasoningEffort', 'reasoningSummary', 'supportedReasoningEfforts'];
  const effortLabels = { off: 'Provider default', none: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Maximum' };
  const toolCatalogs = new Map();
  const detailOpen = new Map(), turnNodes = new Map();
  const collapsedOnComplete = new Set();
  let timer, approvalCards = [], noticeSource;
  const liveTimers = new Map();
  $('prompt').value = saved.draft || '';
  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  /** Shows a banner and records its source so resolved settings errors can be dismissed. */
  function notice(text, error = false, source) {
    noticeSource = source;
    $('notice').hidden = false; $('notice').classList.toggle('error', error); $('noticeText').textContent = text;
  }
  /** Shows the conversation or settings in the main column, saving settings when leaving them. */
  function setPage(next) {
    if (next !== 'chat' && toolPicker) closeToolPicker();
    if (next !== 'chat') closePermissionPicker(false);
    if (page === 'settings' && next !== 'settings') {
      saveSettingsForm();
      if (!$('settingsError').hidden) notice($('settingsError').textContent, true, 'settings');
    }
    page = next;
    $('settings').hidden = next !== 'settings';
    $('chat').hidden = next !== 'chat';
    $('composerArea').hidden = next !== 'chat';
    $('closeChat').hidden = next !== 'chat';
    if (next === 'settings' && state && !settingsDirty) populateSettings(state.settings);
    if (next === 'chat') {
      if (historyExpanded) renderHistory();
      $('prompt').focus();
      if (state?.running || $('approvals').childElementCount) scrollBottom(true);
    }
  }
  /** Saves the current chat's draft text and images, the remembered tool selection, and the page layout. */
  function saveDraft() {
    const sessionId = state?.session.id ?? saved.sessionId;
    if (sessionId && !deletedChats.has(sessionId)) drafts.set(sessionId, { text: $('prompt').value, images: attachments });
    host.setState({ drafts: Object.fromEntries(drafts), sessionId, historyExpanded, sidebarWidth, viewerWidth,
      ...(selectedTools === undefined ? {} : { lastEnabledTools: [...selectedTools] }) });
  }

  /** Shows or hides the history sidebar without changing the selected chat, draft, or reading position. */
  function setHistoryExpanded(expanded) {
    const follow = page === 'chat' && nearBottom();
    historyExpanded = expanded;
    $('toggleHistory').setAttribute('aria-expanded', String(expanded));
    $('history').hidden = !expanded;
    $('historySplitter').hidden = !expanded;

    // Refresh activity accumulated while collapsed and preserve following the latest reply.
    if (expanded) renderHistory();
    if (follow) scrollBottom(true);
  }

  /** Limits a pane width to its range, never below the range's minimum. */
  function clampWidth(width, min, max) { return Math.round(Math.max(min, Math.min(width, max))); }

  /** Applies the sidebar width, keeping room for the conversation. */
  function setSidebarWidth(width) {
    sidebarWidth = clampWidth(width, SIDEBAR.min, Math.min(SIDEBAR.max, window.innerWidth - MAIN_MIN));
    $('app').style.setProperty('--sidebar-width', `${sidebarWidth}px`);
    $('historySplitter').setAttribute('aria-valuenow', String(sidebarWidth));
  }

  /** Applies the viewer width, keeping room for the sidebar and the conversation. */
  function setViewerWidth(width) {
    const sidebar = historyExpanded ? sidebarWidth : 0;
    viewerWidth = clampWidth(width, VIEWER.min, window.innerWidth - sidebar - MAIN_MIN);
    $('app').style.setProperty('--viewer-width', `${viewerWidth}px`);
    $('viewerSplitter').setAttribute('aria-valuenow', String(viewerWidth));
  }

  /**
   * Lets a splitter resize the pane beside it by dragging or with the arrow keys. `direction` is 1
   * when the pane grows as the splitter moves right (the sidebar) and -1 when it grows as the
   * splitter moves left (the viewer). The final width is saved with the rest of the view state.
   */
  function bindSplitter(splitter, getWidth, setWidth, direction) {
    // Dragging captures the pointer so the drag continues over the other panes.
    splitter.addEventListener('pointerdown', event => {
      if (event.button !== 0) return;
      event.preventDefault();
      splitter.setPointerCapture(event.pointerId);
      const startX = event.clientX, startWidth = getWidth();
      document.body.classList.add('resizing');

      const move = moved => setWidth(startWidth + (moved.clientX - startX) * direction);
      const end = () => {
        splitter.removeEventListener('pointermove', move);
        splitter.removeEventListener('lostpointercapture', end);
        document.body.classList.remove('resizing');
        saveDraft();
      };
      splitter.addEventListener('pointermove', move);
      splitter.addEventListener('lostpointercapture', end);
    });

    // Arrow keys move the splitter in small steps.
    splitter.addEventListener('keydown', event => {
      const step = event.key === 'ArrowRight' ? 16 : event.key === 'ArrowLeft' ? -16 : 0;
      if (!step) return;
      event.preventDefault();
      setWidth(getWidth() + step * direction);
      saveDraft();
    });
  }

  /**
   * Sets up the pane widths and the file viewer. The viewer is a separate page that the main
   * process lays over the empty `viewerSlot` element, so this page shows the slot while the main
   * process reports the viewer open, and reports the slot's position whenever it moves or resizes.
   */
  function initLayout() {
    setSidebarWidth(sidebarWidth);
    setViewerWidth(viewerWidth);
    bindSplitter($('historySplitter'), () => sidebarWidth, setSidebarWidth, 1);
    bindSplitter($('viewerSplitter'), () => viewerWidth, setViewerWidth, -1);

    const layout = window.aigentLayout;
    let viewerOpen = false, reported = '';

    // Report the slot's bounds in CSS pixels, skipping repeats of the last report.
    const reportViewerBounds = () => {
      if (!viewerOpen) return;
      const rect = $('viewerSlot').getBoundingClientRect();
      const bounds = { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
      const key = JSON.stringify(bounds);
      if (key === reported) return;
      reported = key;
      layout.setViewerBounds(bounds);
    };

    // A window resize can move the slot without resizing it, so both events report.
    new ResizeObserver(reportViewerBounds).observe($('viewerSlot'));
    window.addEventListener('resize', () => {
      setSidebarWidth(sidebarWidth);
      setViewerWidth(viewerWidth);
      reportViewerBounds();
    });

    // The host says when the viewer opens or closes, including once after this page loads.
    layout.onViewer(open => {
      viewerOpen = open;
      reported = '';
      $('viewerSlot').hidden = !open;
      $('viewerSplitter').hidden = !open;
      if (open) setViewerWidth(viewerWidth);
      reportViewerBounds();
    });
  }

  function restoreDraft(sessionId) {
    const draft = drafts.get(sessionId);
    attachments = draft?.images || []; $('prompt').value = draft?.text || '';
    renderToolsButton();
  }

  /** Shows the selection that will be captured by the next message in this chat. */
  function renderToolsButton() {
    $('toolsButton').textContent = toolSelectionLabel(selectedTools);
  }

  /** Shows net changes for this chat and opens native diffs using host-recorded file identities. */
  function renderFileChanges() {
    const files = state?.fileChanges || [];
    $('fileChanges').hidden = !files.length;
    $('fileChangesTitle').textContent = `Changed files (${files.length})`;
    const rows = files.map(file => {
      const row = el('button', 'file-change');
      row.type = 'button';
      row.title = `${file.path} — Open diff against chat original`;
      const name = file.path.split('/').pop();
      row.append(el('span', 'file-change-name', name));

      // Parent paths distinguish files with the same name without crowding the line counts.
      const parent = file.path.slice(0, file.path.length - name.length).replace(/\/$/, '');
      if (parent) row.append(el('span', 'file-change-path', parent));
      const counts = el('span', 'file-change-counts');
      counts.append(el('span', 'lines-added', `+${file.added}`), el('span', 'lines-removed', `-${file.removed}`));
      if (file.binary) counts.append(el('span', 'muted', 'Binary'));
      row.append(counts);
      row.addEventListener('click', () => postChat('openFileDiff', { id: file.id }));
      return row;
    });
    $('fileChangesList').replaceChildren(...rows);
  }
  function toolSelectionLabel(selection) {
    return selection === undefined ? 'Tools: All' : selection.length ? `Tools: ${selection.length}` : 'Tools: Off';
  }

  /** Releases temporary discovery when leaving its chat or closing its controls. */
  function closeToolPicker() {
    if (toolPicker?.loading) post('cancelToolDiscovery', { sessionId: toolPicker.sessionId });
    const opener = toolPicker?.opener;
    toolPicker = undefined;
    $('toolPicker').hidden = true;
    document.querySelectorAll('[aria-controls="toolPicker"]').forEach(button => button.setAttribute('aria-expanded', 'false'));
    renderRunning();
    if (opener?.isConnected) opener.focus();
  }

  /** Opens draft controls or the catalog recorded with a sent turn, without changing global settings. */
  function openToolPicker(turn, opener) {
    closePermissionPicker(false);
    if (toolPicker) closeToolPicker();
    const catalog = turn?.availableTools ?? toolCatalogs.get(state.session.id) ?? [];
    toolPicker = { sessionId: state.session.id, turnId: turn?.id, catalog,
      selection: turn ? turn.enabledTools : selectedTools, loading: false, statuses: {}, opener };
    $('toolPicker').hidden = false;
    opener.setAttribute('aria-expanded', 'true');
    renderToolPicker();
    if (!turn && !toolCatalogs.has(state.session.id)) discoverTools();
    $('closeToolPicker').focus();
  }

  /** Synchronizes the approval button and radio options with the host's current chat mode. */
  function renderPermissionMode() {
    const mode = state?.permissionMode || 'normal';
    const label = { normal: 'Normal', auto: 'Auto', always: 'ALWAYS' }[mode];
    $('permissionMode').textContent = `Approval: ${label}`;
    $('permissionMode').dataset.mode = mode;
    $('permissionPicker').querySelectorAll('input').forEach(input => { input.checked = input.value === mode; });
  }

  /** Hides approval options and optionally returns keyboard focus to their button. */
  function closePermissionPicker(restoreFocus = true) {
    if ($('permissionPicker').hidden) return;
    $('permissionPicker').hidden = true;
    $('permissionMode').setAttribute('aria-expanded', 'false');
    if (restoreFocus) $('permissionMode').focus();
  }

  /** Reveals approval choices above the composer and focuses the current mode. */
  function openPermissionPicker() {
    if (toolPicker) closeToolPicker();
    renderPermissionMode();

    // Show one composer picker at a time and use native radio keyboard navigation.
    $('permissionPicker').hidden = false;
    $('permissionMode').setAttribute('aria-expanded', 'true');
    $('permissionPicker').querySelector('input:checked').focus();
  }

  /** Requests command discovery from the host, where trust, credentials, and server acceptance remain enforced. */
  function discoverTools() {
    if (!toolPicker || toolPicker.turnId || toolPicker.loading) return;
    toolPicker.loading = true;
    toolPicker.requestId = crypto.randomUUID();
    toolPicker.statuses = {};
    post('discoverTools', { sessionId: toolPicker.sessionId, requestId: toolPicker.requestId });
    renderToolPicker(); renderRunning();
  }

  /** Saves a draft allowlist or applies a live selection to later requests and pending tool calls. */
  function selectTools(selection) {
    if (!toolPicker) return;
    toolPicker.selection = selection;
    if (toolPicker.turnId) {
      const turn = state.session.turns.find(turn => turn.id === toolPicker.turnId);
      if (turn?.status !== 'running') return;
      turn.enabledTools = selection;
      postChat('turnTools', { turnId: turn.id, enabledTools: selection });
      const button = turnNodes.get(turn.id)?.tools;
      if (button) button.textContent = toolSelectionLabel(selection);
    } else {
      selectedTools = selection;
      saveDraft(); renderToolsButton();
    }
    renderToolPicker();
  }

  /** Builds safe, grouped checkboxes for built-in tools and each MCP server's commands. */
  function renderToolPicker() {
    if (!toolPicker) return;
    const turn = state.session.turns.find(turn => turn.id === toolPicker.turnId);
    const readOnly = !!toolPicker.turnId && turn?.status !== 'running';
    $('toolPickerHint').textContent = readOnly
      ? 'Recorded selection for this turn. Use Fork & edit to change tools and resend.'
      : toolPicker.turnId ? 'Changes affect upcoming requests. Switching a tool off cancels its pending or running calls.'
        : 'Choose tools for your next message. Server discovery may require startup approval. Tool permissions still apply.';
    $('refreshTools').hidden = !!toolPicker.turnId;
    $('refreshTools').disabled = toolPicker.loading;
    $('enableAllTools').disabled = readOnly || toolPicker.loading;
    $('disableAllTools').disabled = readOnly;
    $('toolPickerStatus').textContent = [toolPicker.loading ? 'Discovering commands…' : '',
      ...Object.entries(toolPicker.statuses).map(([id, status]) => `${id}: ${status}`)].filter(Boolean).join('\n');

    // Preserve selected identities absent from a refreshed catalog so unavailable tools stay visible.
    const catalog = [...toolPicker.catalog];
    for (const name of toolPicker.selection || []) {
      if (!catalog.some(tool => tool.name === name)) catalog.push({ name, label: name, group: 'Unavailable tools', description: 'Not currently available.' });
    }
    // Remember which tool or group checkbox had focus so keyboard users keep their place after re-rendering.
    const focused = $('toolPickerList').contains(document.activeElement) ? document.activeElement : undefined;
    const focusedGroup = focused?.dataset.group, focusedTool = focusedGroup === undefined ? focused?.value : undefined;
    const container = $('toolPickerList'); container.replaceChildren();
    if (!catalog.length && !toolPicker.loading) container.append(el('p', 'hint', turn && !turn.availableTools
      ? 'This older turn has no recorded tool catalog.' : 'No commands available. Check tool settings and server status.'));

    // Collect tools by group (a built-in set or one MCP server) in catalog order.
    const groups = new Map();
    for (const tool of catalog) {
      if (!groups.has(tool.group)) groups.set(tool.group, []);
      groups.get(tool.group).push(tool);
    }
    const isSelected = name => toolPicker.selection === undefined || toolPicker.selection.includes(name);
    const locked = readOnly || toolPicker.loading;

    /** Turns the named tools on or off, starting from the full catalog when every tool is currently on. */
    const setTools = (names, enabled) => {
      const selection = new Set(toolPicker.selection ?? toolPicker.catalog.map(tool => tool.name));
      for (const name of names) if (enabled) selection.add(name); else selection.delete(name);
      selectTools([...selection]);
    };

    for (const [groupName, tools] of groups) {
      const unavailable = groupName === 'Unavailable tools';
      const fieldset = el('fieldset', 'tool-picker-group'), legend = el('legend');

      // The heading checkbox switches the whole group and shows a mixed state when only some tools are on.
      const groupLabel = el('label', 'tool-picker-group-toggle'), groupCheckbox = el('input');
      const names = tools.map(tool => tool.name), onCount = names.filter(isSelected).length;
      groupCheckbox.type = 'checkbox'; groupCheckbox.dataset.group = groupName;
      groupCheckbox.checked = onCount === names.length;
      groupCheckbox.indeterminate = onCount > 0 && onCount < names.length;
      groupCheckbox.disabled = locked || unavailable;
      groupLabel.title = `Turn every tool in ${groupName} on or off`;
      groupCheckbox.addEventListener('change', () => setTools(names, groupCheckbox.checked));
      groupLabel.append(groupCheckbox, el('span', '', groupName));
      legend.append(groupLabel); fieldset.append(legend); container.append(fieldset);
      if (focusedGroup === groupName) groupCheckbox.focus();

      // Individual tool checkboxes follow the heading.
      for (const tool of tools) {
        const label = el('label', 'tool-picker-option'), checkbox = el('input');
        checkbox.type = 'checkbox'; checkbox.value = tool.name;
        checkbox.checked = isSelected(tool.name);
        checkbox.disabled = locked || unavailable;
        label.title = tool.description;
        checkbox.addEventListener('change', () => setTools([tool.name], checkbox.checked));
        label.append(checkbox, el('span', '', tool.label)); fieldset.append(label);
        if (focusedTool === tool.name) checkbox.focus();
      }
    }
  }
  /**
   * Returns a row of image thumbnails for a message or tool result. Clicking a thumbnail, or
   * pressing Enter or Space on it, opens the image full size in the image viewer dialog.
   */
  function gallery(images) {
    const container = el('div', 'image-gallery');
    for (const image of images || []) {
      const img = el('img');
      img.src = image.dataUrl; img.alt = image.name; img.title = `${image.name} (click to enlarge)`;

      // Make the thumbnail behave like a button for mouse and keyboard users.
      img.tabIndex = 0;
      img.setAttribute('role', 'button');
      img.addEventListener('click', () => openImageViewer(image));
      img.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        openImageViewer(image);
      });
      container.append(img);
    }
    return container;
  }

  /**
   * Shows `image` full size in the modal image viewer, captioned with its name and pixel size.
   * The dialog covers only the part of the window left of the file viewer slot, because the
   * file viewer is a separate view drawn above this page. Escape or any click closes it.
   */
  function openImageViewer(image) {
    const dialog = $('imageViewer'), picture = $('imageViewerImage'), caption = $('imageViewerCaption');

    // Keep the dialog clear of the file viewer while it is open.
    const slot = $('viewerSlot');
    const cover = slot.hidden ? 0 : Math.max(0, window.innerWidth - slot.getBoundingClientRect().left);
    dialog.style.setProperty('--image-viewer-right', `${cover}px`);

    // The pixel size is known only once the image has decoded.
    caption.textContent = image.name;
    picture.onload = () => { caption.textContent = `${image.name} · ${picture.naturalWidth} × ${picture.naturalHeight} px`; };
    picture.alt = image.name;
    picture.src = image.dataUrl;

    dialog.setAttribute('aria-label', image.name);
    if (!dialog.open) dialog.showModal();
  }
  function renderAttachments() {
    $('attachments').replaceChildren();
    attachments.forEach((image, index) => {
      const container = el('div', 'attachment'), img = el('img'), remove = el('button', '', '×');
      img.src = image.dataUrl; img.alt = image.name; img.title = image.name;
      remove.type = 'button'; remove.title = `Remove ${image.name}`; remove.setAttribute('aria-label', remove.title); remove.disabled = !!state?.running;
      remove.addEventListener('click', () => { attachments.splice(index, 1); renderAttachments(); saveDraft(); });
      container.append(img, remove); $('attachments').append(container);
    });
  }
  function formatJson(value) { try { return JSON.stringify(JSON.parse(value), null, 2); } catch { return value || ''; } }

  /** Returns a single-line preview of the first tool argument, or no preview for empty or invalid arguments. */
  function firstArgumentPreview(argumentsJson) {
    let args;
    try { args = JSON.parse(argumentsJson); } catch { return ''; }
    if (!args || typeof args !== 'object') return '';

    // Preserve strings as readable text and keep structured values in compact JSON form.
    const value = Object.values(args)[0];
    if (value === undefined) return '';
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return text.replace(/\s+/g, ' ').trim();
  }

  function timingLabel(part, now = Date.now()) {
    if (part.status === 'awaiting_approval') return `awaiting approval for ${Math.floor(((part.waitingMs || 0) + Math.max(0, now - (part.waitingStartedAt ?? now))) / 1000)}s`;
    const duration = part.startedAt === undefined ? '' : `${Math.floor(Math.max(0, (part.endedAt ?? now) - part.startedAt) / 1000)}s`;
    if (part.kind === 'reasoning') {
      const label = part.reasoningSource === 'summary' ? 'Thinking summary' : 'Thinking';
      return duration ? `${label} for ${duration}` : label;
    }
    if (part.status === 'running') return duration || '0s';
    return duration ? `${part.status} in ${duration}` : part.status;
  }
  /**
   * Describes what a running turn is waiting on: the model or reviewer before its first output, then an
   * estimate of streamed tokens (about four characters each), naming the tool whose call is being written.
   */
  function activityLabel(activity, turn, now = Date.now()) {
    const seconds = `${Math.floor(Math.max(0, now - activity.startedAt) / 1000)}s`;
    const tokens = chars => `~${formatTokens(Math.ceil(chars / 4))} tokens`;
    if (activity.kind === 'review') {
      const tool = toolDisplayName(activity.toolName, turn);
      return activity.respondingAt === undefined ? `Waiting for reviewer of ${tool} for ${seconds}`
        : `Reviewer assessing ${tool} · ${tokens(activity.outputChars)} · ${seconds}`;
    }

    // Model requests distinguish prefill, a tool call being written, and other streamed output.
    if (activity.respondingAt === undefined) return `Waiting for response for ${seconds}`;
    if (activity.toolKey !== undefined) {
      const tool = activity.toolName ? toolDisplayName(activity.toolName, turn) : 'tool';
      return `Writing ${tool} call · ${tokens(activity.toolChars)} · ${seconds}`;
    }
    return `Model responding · ${tokens(activity.outputChars)} · ${seconds}`;
  }
  function updateTimers() {
    for (const [node, label] of liveTimers) {
      if (!node.isConnected) liveTimers.delete(node);
      else node.textContent = label();
    }
    if (!liveTimers.size && timer !== undefined) { clearInterval(timer); timer = undefined; }
  }
  function timedLabel(node, part, turn) {
    node.textContent = timingLabel(part, turn.status === 'running' ? Date.now() : part.endedAt ?? part.startedAt);
    if (turn.status === 'running' && part.startedAt !== undefined && part.endedAt === undefined
      && (part.kind === 'reasoning' || part.status === 'running')) liveTimers.set(node, () => timingLabel(part));
    if (turn.status === 'running' && part.status === 'awaiting_approval') liveTimers.set(node, () => timingLabel(part));
  }
  function syncTimers() {
    updateTimers();
    if (liveTimers.size && timer === undefined) timer = setInterval(updateTimers, 250);
  }
  /** Shows original server/tool names from the recorded catalog, retaining unknown names as a fallback. */
  function toolDisplayName(name, turn) {
    const tool = turn.availableTools?.find(tool => tool.name === name);
    if (!tool) return name;

    // Catalog labels preserve punctuation and full names lost in provider aliases.
    return tool.group.startsWith('MCP / ') ? `${tool.group.slice(6)}/${tool.label}` : tool.label;
  }

  function renderParts(turn, container) {
    // Read disclosure state before replacing DOM so streaming updates preserve manual expansion.
    container.querySelectorAll('details').forEach(node => detailOpen.set(node.dataset.key, node.open));
    container.replaceChildren();
    for (const part of turn.parts) {
      if (part.kind === 'text' || part.kind === 'error') { container.append(part.kind === 'error' ? el('div', 'error', part.text) : markdownElement(part.text)); continue; }
      const details = el('details', 'part-details'), key = `${turn.id}:${part.id}`, summary = el('summary'), body = el('div', 'detail-body');

      // Collapse each finished disclosure once so users can reopen it during later updates.
      const complete = turn.status !== 'running' || (part.kind === 'reasoning'
        ? part.endedAt !== undefined : !['queued', 'awaiting_approval', 'running'].includes(part.status));
      if (!state.settings.collapseDetailsOnComplete || !complete) collapsedOnComplete.delete(key);
      else if (!collapsedOnComplete.has(key)) {
        detailOpen.set(key, false);
        collapsedOnComplete.add(key);
      }

      details.dataset.key = key; details.open = detailOpen.has(key) ? detailOpen.get(key) : !!state?.settings.expandDetails;
      if (part.kind === 'reasoning') {
        details.classList.add('reasoning');
        const label = el('span', 'reasoning-label'); timedLabel(label, part, turn);
        summary.append(label); body.append(markdownElement(part.text));
      }
      else {
        const status = el('span', 'tool-status'); timedLabel(status, part, turn);
        const name = el('span', 'tool-name', toolDisplayName(part.name, turn));
        name.title = name.textContent;
        summary.append(name);

        // Let the preview shrink to fit while retaining the full value on hover and in the detail body.
        const preview = firstArgumentPreview(part.arguments);
        if (preview) {
          const argument = el('span', 'tool-argument', preview);
          argument.title = preview;
          summary.append(argument);
        }
        summary.append(status);

        body.append(el('div', 'label', 'Arguments'), el('pre', '', formatJson(part.arguments)));
        if (part.result !== undefined) body.append(el('div', 'label', 'Result'), fileTextElement(formatJson(part.result), 'pre'));
        if (part.images?.length) body.append(gallery(part.images));
        if (part.waitingMs !== undefined) body.append(el('div', 'hint', `Approval wait: ${(part.waitingMs / 1000).toFixed(1)}s`));
        if (part.permission) body.append(el('div', 'label', `Authorization: ${part.permission.method}`), el('pre', '', JSON.stringify(part.permission.trace, null, 2)));
        if (part.permission?.review) body.append(reviewInfo(part.permission.review));
      }

      // Use the same decorative expansion indicator for reasoning and tool details.
      const chevron = el('span', 'detail-chevron'); chevron.setAttribute('aria-hidden', 'true');
      summary.append(chevron);
      details.append(summary, body); container.append(details);
    }

    // Live activity replaces the generic indicator and keeps its elapsed time ticking between updates.
    if (turn.status !== 'running') return;
    const thinking = el('div', 'thinking', turn.parts.length ? 'Agent working' : 'Waiting for model');
    if (turn.activity) {
      const activity = turn.activity, label = () => activityLabel(activity, turn);
      thinking.textContent = label();
      liveTimers.set(thinking, label);
    }
    container.append(thinking);
  }
  function messageTime(value) {
    const node = el('time', 'message-time'), date = new Date(value);
    if (!Number.isNaN(date.getTime())) {
      node.dateTime = date.toISOString();
      node.textContent = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      node.title = date.toLocaleString();
    }
    return node;
  }
  function assistantTime(turn) {
    const footer = document.createDocumentFragment();
    footer.append(messageTime(turn.assistantCreatedAt ?? turn.createdAt));
    if (turn.modelConfig) footer.append(el('span', 'turn-model', `${turn.modelConfig.profileName} · ${turn.modelConfig.model} · ${effortLabel(turn.modelConfig.reasoningEffort)}`));
    return footer;
  }
  function renderTurn(turn) {
    const section = el('section', 'turn'), userGroup = el('div', 'user-message-group'), user = el('div', 'user-message'), footer = el('div', 'message-footer'), fork = el('button', 'quiet fork-button', 'Fork & edit');
    section.dataset.turnId = turn.id; user.setAttribute('aria-label', 'User message');
    fork.type = 'button'; fork.disabled = state.running; fork.title = 'Create a new chat with history before this message, then edit and resend it.';
    fork.addEventListener('click', () => postChat('fork', { turnId: turn.id }));
    const tools = el('button', 'quiet turn-tools-button', toolSelectionLabel(turn.enabledTools));
    tools.type = 'button'; tools.setAttribute('aria-controls', 'toolPicker'); tools.setAttribute('aria-expanded', 'false');
    tools.addEventListener('click', () => openToolPicker(state.session.turns.find(item => item.id === turn.id), tools));
    user.append(fileTextElement(turn.text, 'div', 'message-text'));
    if (turn.images.length) user.append(gallery(turn.images));
    footer.append(fork, tools, messageTime(turn.createdAt)); user.append(footer); userGroup.append(user);
    const assistant = el('div', 'assistant-message'), assistantFooter = el('div', 'message-footer'), parts = el('div', 'assistant-parts');
    assistant.setAttribute('aria-label', 'Assistant message'); renderParts(turn, parts);
    assistantFooter.append(assistantTime(turn));
    assistant.append(parts, assistantFooter); section.append(userGroup, assistant); turnNodes.set(turn.id, { section, parts, assistantFooter, tools }); return section;
  }
  function nearBottom() { const chat = $('chat'); return chat.scrollHeight - chat.scrollTop - chat.clientHeight < 100; }
  function scrollBottom(instant = false) {
    if (page !== 'chat') return;
    const chat = $('chat'), behavior = chat.style.scrollBehavior;
    // Navigation jumps immediately so a previous smooth scroll cannot leave a live chat above the latest output.
    if (instant) chat.style.scrollBehavior = 'auto';
    chat.scrollTop = chat.scrollHeight;
    if (instant) chat.style.scrollBehavior = behavior;
  }
  /** Shows the saved project guidance above user turns without starting a model response. */
  function renderWorkspaceInstructions() {
    const instructions = state.session.workspaceInstructions;
    if (!instructions) return;

    const details = el('details', 'workspace-instructions'), summary = el('summary', '', 'Workspace instructions (agents.md)');
    details.dataset.key = `${state.session.id}:workspace-instructions`;
    details.open = detailOpen.get(details.dataset.key) ?? false;
    const body = el('div', 'detail-body');
    body.append(fileTextElement(instructions.path), fileTextElement(instructions.text, 'pre'));
    details.append(summary, body);
    $('messages').append(details);
  }

  function renderSession(forceBottom = false) {
    const follow = forceBottom || nearBottom();
    $('messages').querySelectorAll('details').forEach(node => detailOpen.set(node.dataset.key, node.open));
    $('chatTitle').textContent = state.session.title; $('chatTitle').title = state.session.title;
    const profile = activeProfile();
    $('modelLabel').textContent = `${profile.model} · ${profile.apiMode === 'responses' ? 'Responses' : 'Chat Completions'}${state.session.forkedFrom ? ' · Forked chat' : ''}`;
    renderModelSelectors();
    $('messages').replaceChildren(); turnNodes.clear();
    renderWorkspaceInstructions();
    state.session.turns.forEach(turn => $('messages').append(renderTurn(turn)));
    syncTimers();
    $('emptyState').hidden = !!state.session.turns.length; renderUsage(); renderRunning(); renderServers(); if (follow) scrollBottom(forceBottom);
  }
  function formatTokens(value) {
    if (value < 1000) return String(value);
    const kilo = Number((value / 1000).toFixed(1));
    return kilo < 1000 ? `${kilo}k` : `${Number((value / 1000000).toFixed(1))}M`;
  }
  function renderUsage() {
    // A new turn may not have a report yet. Keep the last reported input count.
    const latest = [...state.session.turns].reverse().find(turn => turn.lastUsage)?.lastUsage;
    const context = $('contextUsage'), maximum = activeProfile().maxContextTokens;
    context.textContent = latest ? `Context: ${formatTokens(latest.input)}` : 'Context: —';
    context.title = latest
      ? `Last reported request input: ${latest.input.toLocaleString()} tokens, including cached input, history, instructions, and tools. New messages and tool results are reflected after the next API report.`
      : 'No input token count reported by the API yet.';
    if (latest && maximum > 0) {
      context.textContent += `/${formatTokens(maximum)} (${Math.round(latest.input / maximum * 100)}%)`;
      context.title += ` Configured maximum: ${maximum.toLocaleString()} tokens. Output and reasoning also need space in the context window.`;
    }
    const usage = state.session.usage;
    if (!usage?.total) { $('usage').textContent = 'No token usage reported yet'; return; }
    $('usage').textContent = `Usage: ${formatTokens(usage.total)} tokens · ${formatTokens(usage.cached)} cached`;
    $('usage').title = `Cumulative API usage: ${usage.total.toLocaleString()} tokens · ${usage.cached.toLocaleString()} cached. Updated after each model request. Cached tokens are included in input. Totals include history copied into forks. No live estimate is shown.`;
  }
  function renderRunning() {
    const generationBusy = state?.running || submitting, busy = generationBusy || settingsSaving || selectionPending || !!toolPicker?.loading;
    $('sendButton').hidden = !!state?.running; $('stopButton').hidden = !state?.running;
    for (const id of ['sendButton', 'attachButton']) $(id).disabled = busy;
    $('toolsButton').disabled = !!(generationBusy || settingsSaving);
    for (const id of ['newButton', 'renameButton']) $(id).disabled = submitting || settingsSaving;
    const anyRunning = state?.anyRunning ?? state?.running;
    for (const id of ['keyButton', 'secretButton', 'reviewerKeyButton']) $(id).disabled = anyRunning || submitting || settingsSaving;
    document.querySelectorAll('#settingsForm input, #settingsForm select, #settingsForm textarea').forEach(field => { field.disabled = anyRunning || submitting; });
    for (const id of ['addProfile', 'removeProfile']) $(id).disabled = anyRunning || submitting || settingsSaving || (id === 'removeProfile' && profileDrafts.length < 2);
    for (const id of ['modelSelector', 'effortSelector']) $(id).disabled = !!(generationBusy || settingsSaving || selectionPending);
    $('prompt').disabled = busy; $('imageFiles').disabled = busy;
    document.querySelectorAll('.fork-button').forEach(button => { button.disabled = busy; }); renderAttachments();

    // Refresh existing history controls as saves and submissions start or finish.
    document.querySelectorAll('#history .session-row button').forEach(button => { button.disabled = submitting || settingsSaving; });
  }

  function chatLabel(session) {
    return [session.title, session.awaitingApproval ? 'Needs approval' : session.running ? 'Running' : '', session.unread ? 'Unread' : ''].filter(Boolean).join(' · ');
  }

  /** Keeps background activity visible in the header even when the history sidebar is hidden. */
  function renderHistoryActivity() {
    if (!state) return;
    const running = state.sessions.filter(session => session.running).length;
    const waiting = state.sessions.filter(session => session.awaitingApproval).length;
    $('chatActivity').textContent = [running ? `${running} running` : '', waiting ? `${waiting} awaiting approval` : ''].filter(Boolean).join(' · ');
    $('chatActivity').hidden = !running && !waiting;
  }
  function renderServers() {
    $('bashStatus').textContent = `Bash: ${state.bashStatus || 'Unavailable'}`;

    // Keep shell lifetime details and the total tool count available without expanding the status row.
    $('bashStatus').title = [`${state.toolCount || 0} tools`, state.shellNotice].filter(Boolean).join('\n');

    $('serverStatus').replaceChildren();
    if (!state.trusted && Object.values(state.settings.mcpServers).some(server => server.enabled !== false)) $('serverStatus').append(el('div', '', 'Trust this workspace to enable MCP tools.'));
    Object.entries(state.serverStatus || {}).forEach(([id, status]) => $('serverStatus').append(el('div', '', `${id}: ${status}`)));
    $('serverStatus').hidden = !$('serverStatus').childElementCount;
  }
  /** Lists searchable running and saved chats while preserving list scroll and keyboard focus. */
  function renderHistory() {
    const scrollTop = $('historyContent').scrollTop;
    const focused = document.activeElement;
    const focusedSession = focused?.closest('#history .session-row')?.dataset.sessionId;
    const focusedAction = focused?.dataset.sessionAction;
    $('sessionList').replaceChildren(); $('runningSessionList').replaceChildren();
    const query = $('historySearch').value.toLowerCase(), sessions = (state?.sessions || []).filter(session => session.title.toLowerCase().includes(query));
    $('runningChats').hidden = !sessions.some(session => session.running);
    if (!sessions.some(session => !session.running)) $('sessionList').append(el('p', 'muted', 'No saved chats found.'));

    // Running rows show live activity and an elapsed timer; saved rows show a compact title and deletion.
    for (const session of sessions) {
      const row = el('div', `session-row${session.id === state.session.id ? ' active' : ''}`), open = el('button');
      row.dataset.sessionId = session.id;
      open.dataset.sessionAction = 'open';
      if (session.id === state.session.id) open.setAttribute('aria-current', 'true');
      open.disabled = submitting || settingsSaving;
      open.append(el('span', 'session-title', chatLabel(session)));
      open.addEventListener('click', () => { saveDraft(); post('openSession', { id: session.id }); setPage('chat'); });
      row.append(open);

      if (session.running) {
        const preview = el('span', 'session-activity', session.activityText || 'Waiting for model');
        preview.title = preview.textContent;
        open.append(preview);

        const elapsed = el('span', 'session-elapsed muted');
        elapsed.title = 'Time on the current response or tool stage';
        const timing = { kind: 'tool', status: 'running', startedAt: session.stepStartedAt ?? Date.parse(session.updatedAt) };
        timedLabel(elapsed, timing, { status: 'running' });
        row.append(elapsed); $('runningSessionList').append(row);
      } else {
        const remove = el('button', 'quiet', '×');
        remove.dataset.sessionAction = 'delete';
        remove.disabled = submitting || settingsSaving; remove.title = 'Delete chat'; remove.setAttribute('aria-label', `Delete ${session.title}`);
        remove.addEventListener('click', () => post('deleteSession', { id: session.id }));
        row.append(remove); $('sessionList').append(row);
      }
    }

    // Activity snapshots replace rows, so restore focus to the same action when it still exists.
    if (focusedSession) {
      const row = Array.from($('history').querySelectorAll('.session-row')).find(row => row.dataset.sessionId === focusedSession);
      const button = row?.querySelector(`[data-session-action="${focusedAction === 'delete' ? 'delete' : 'open'}"]`);
      (button || $('historySearch')).focus({ preventScroll: true });
    }
    $('historyContent').scrollTop = scrollTop;
    syncTimers();
  }
  /** Resolves the selected chat's model without changing shared settings. */
  function activeProfile() {
    const profiles = state.settings.modelProfiles;
    return profiles.find(profile => profile.id === (state.activeProfileId || state.session.modelProfileId))
      || profiles.find(profile => profile.id === state.settings.defaultProfileId) || profiles[0];
  }

  /** Replaces selector choices using text nodes so profile names cannot inject markup. */
  function selectOptions(select, options, value) {
    select.replaceChildren(...options.map(([id, label]) => {
      const option = el('option', '', label); option.value = id; return option;
    }));
    select.value = value;
  }

  /** Offers only the active profile's declared reasoning levels and the provider's default behavior. */
  function renderModelSelectors() {
    const profile = activeProfile();
    selectOptions($('modelSelector'), state.settings.modelProfiles.map(profile => [profile.id, profile.name]), profile.id);
    const effort = state.activeEffort ?? state.session.reasoningEfforts?.[profile.id] ?? profile.reasoningEffort;
    selectOptions($('effortSelector'), ['off', ...profile.supportedReasoningEfforts].map(value => [value, effortLabel(value)]), effort);
    $('effortSelector').hidden = !profile.supportedReasoningEfforts.length;
  }

  /** Keeps the profile editor and default-profile list aligned with locally edited names. */
  function renderProfileLists(defaultId = $('defaultProfileId').value) {
    const choices = profileDrafts.map(profile => [profile.id, profile.name]);
    selectOptions($('profileEditor'), choices, editingProfileId);
    selectOptions($('defaultProfileId'), choices, defaultId || state.settings.defaultProfileId || profileDrafts[0].id);
    $('removeProfile').disabled = profileDrafts.length < 2 || settingsSaving || state.anyRunning || state.running;
  }

  /** Shows a profile's controls without discarding other unsaved profile edits. */
  function populateProfile() {
    const profile = profileDrafts.find(profile => profile.id === editingProfileId), form = $('settingsForm');
    for (const key of ['endpointUrl', 'apiMode', 'model', 'credentialId', 'maxContextTokens', 'temperature', 'reasoningSummary']) {
      const field = form.elements.namedItem(key);
      if (field.type === 'checkbox') field.checked = profile[key];
      else field.value = profile[key] ?? '';
    }
    form.elements.namedItem('profileName').value = profile.name;
    $('supportedReasoningEfforts').value = profile.supportedReasoningEfforts.join(', ');
    syncDefaultEffort(profile.reasoningEffort);
    renderProfileKey();
  }

  /** Labels known effort names and shows provider-specific names exactly as configured. */
  function effortLabel(effort) {
    return effortLabels[effort] || effort;
  }

  /**
   * Parses the comma-separated supported effort field into unique names in entry order.
   * Throws when a name contains unsupported characters or uses the reserved off value.
   */
  function supportedEfforts() {
    const names = $('supportedReasoningEfforts').value.split(',').map(effort => effort.trim()).filter(Boolean);
    const invalid = names.find(effort => effort === 'off' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/.test(effort));
    if (invalid !== undefined) throw new Error(`Invalid reasoning effort "${invalid}". Use up to 40 letters, numbers, dots, underscores, or hyphens; off is reserved.`);
    return [...new Set(names)];
  }

  /** Restricts the initial effort to the profile's entered supported values, ignoring the list while it is invalid. */
  function syncDefaultEffort(value = $('settingsForm').elements.namedItem('reasoningEffort').value) {
    let supported;
    try { supported = supportedEfforts(); } catch { return; }
    selectOptions($('settingsForm').elements.namedItem('reasoningEffort'), ['off', ...supported].map(effort => [effort, effortLabel(effort)]),
      value === 'off' || supported.includes(value) ? value : 'off');
  }

  /** Reports credentials for the edited profile only after its current route has been saved. */
  function renderProfileKey() {
    const profile = profileDrafts.find(profile => profile.id === editingProfileId);
    const configured = state.settings.modelProfiles.find(value => value.id === profile?.id);
    const saved = configured && profile.endpointUrl === configured.endpointUrl && profile.credentialId === configured.credentialId
      && (state.profileKeys?.[profile.id] ?? state.apiKeySet);
    $('keyStatus').textContent = saved ? 'API key saved securely' : 'No API key saved for this endpoint';
    $('keyButton').textContent = saved ? 'Change API key' : 'Set API key';
  }

  function populateSettings(settings) {
    $('appVersion').textContent = `Aigent Desktop version ${state.version}`;
    for (const [key, value] of Object.entries(settings)) {
      const field = $('settingsForm').elements.namedItem(key); if (!field) continue;
      if (field.type === 'checkbox') field.checked = value;
      else field.value = key === 'mcpServers' ? JSON.stringify({ mcpServers: value }, null, 2)
        : key === 'permission' ? JSON.stringify(value, null, 2) : value ?? '';
    }
    profileDrafts = structuredClone(settings.modelProfiles);
    if (!profileDrafts.some(profile => profile.id === editingProfileId)) editingProfileId = settings.defaultProfileId || profileDrafts[0].id;
    renderProfileLists(settings.defaultProfileId);
    populateProfile();
    $('permissionContext').textContent = `Tool workspace context (first root): ${state.permissionContext || '(no workspace folder)'}`;
    $('permissionSources').textContent = JSON.stringify(state.permissionLayers || [], null, 2) + (state.permissionDiagnostics ? `\n${state.permissionDiagnostics}` : '');
  }

  /** Renders the selected chat's approval controls and reveals newly pending decisions. */
  function renderApprovals() {
    const container = $('approvals');
    const previousIds = new Set(Array.from(container.children, node => node.dataset.approvalId));
    const cards = approvalCards.filter(card => card.chatId === state?.session.id);

    // Approval controls use only host-generated IDs. All untrusted text uses textContent.
    container.replaceChildren();
    for (const card of cards) {
      const node = el('section', 'approval-card');
      node.dataset.approvalId = card.id;
      node.append(el('strong', '', card.kind === 'repeat' ? 'Repeated tool call' : card.kind === 'server' ? 'Accept server startup' : 'Tool approval'),
        el('div', '', `${card.serverId}${card.toolName ? `/${card.toolName}` : ''}`),
        el('p', 'hint', card.scope), el('pre', '', JSON.stringify(card.redactedArguments ?? card.arguments, null, 2)));
      if (card.review) node.append(reviewInfo(card.review));
      if (card.source?.kind === 'builtin') node.append(el('pre', 'hint', JSON.stringify(card.source.context, null, 2)));
      if (card.kind !== 'server') {
        const inspect = el('details'), summary = el('summary', '', 'Inspect complete arguments (may contain secrets)');
        inspect.append(summary, el('pre', '', JSON.stringify(card.arguments, null, 2))); node.append(inspect);
      }
      if (card.trace) node.append(el('pre', 'hint', JSON.stringify(card.trace, null, 2)));
      const choices = card.kind === 'tool' ? [['once', 'Allow once'], ['chat', 'Allow matching calls for this chat'], ['reject', 'Reject']]
        : card.kind === 'repeat' ? [['continue', 'Continue once'], ['stop', 'Stop turn']] : [['once', 'Accept configuration'], ['reject', 'Reject startup']];
      const actions = el('div', 'approval-actions');
      for (const [decision, label] of choices) {
        const button = el('button', 'secondary', label);
        button.type = 'button';
        button.addEventListener('click', () => {
          actions.querySelectorAll('button').forEach(button => { button.disabled = true; });
          postChat('approvalReply', { id: card.id, decision });
        });
        actions.append(button);
      }
      node.append(actions); container.append(node);
    }
    renderPermissionMode();
    $('permissionDiagnostic').textContent = state?.permissionDiagnostics ? `Tools disabled: ${state.permissionDiagnostics}` : '';
    $('permissionDiagnostic').hidden = !state?.permissionDiagnostics;

    // Reveal new decisions after their height is included, without interrupting other pages or repeated updates.
    if (page === 'chat' && cards.some(card => !previousIds.has(card.id))) scrollBottom(true);
  }

  function reviewInfo(review) {
    const node = el('div', 'review-assessment'), assessment = review.assessment;
    if (assessment) {
      node.append(el('p', '', `Risk: ${assessment.risk}`));
      if (typeof assessment.explanation === 'string' && assessment.explanation.trim()) {
        node.append(el('p', 'hint', `Why: ${assessment.explanation}`));
      }
    }
    else node.append(el('p', '', 'Risk: unavailable · Manual approval required'), el('p', 'hint', review.error || 'Reviewer unavailable.'));
    return node;
  }

  function focusApprovals() {
    if (approvalCards.some(card => card.chatId === state?.session.id)) {
      setPage('chat');
      scrollBottom(true);
    }
  }
  async function addImages(files) {
    if (state?.running || submitting) return;
    const sessionId = state?.session.id;
    try {
      const selected = Array.from(files);
      if (attachments.length + selected.length > 10) throw new Error('Attach up to 10 images.');
      if (selected.some(file => !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type))) throw new Error('Use PNG, JPEG, WebP, or GIF images.');
      if (selected.some(file => file.size > 20 * 1024 * 1024)) throw new Error('Each image must be smaller than 20 MB.');
      const added = await Promise.all(selected.map(file => new Promise((resolve, reject) => {
        const reader = new FileReader(); reader.onerror = () => reject(new Error(`Could not read ${file.name}.`));
        reader.onload = () => resolve({ id: crypto.randomUUID(), name: file.name || 'Pasted image', dataUrl: reader.result }); reader.readAsDataURL(file);
      })));
      if ([...attachments, ...added].reduce((size, image) => size + image.dataUrl.length * .75, 0) > 50 * 1024 * 1024) throw new Error('Images must be smaller than 50 MB in total.');
      if (state?.session.id !== sessionId || state?.running || submitting) return;
      attachments.push(...added); renderAttachments(); saveDraft();
    } catch (error) { notice(error.message, true); }
  }
  $('composer').addEventListener('submit', event => {
    event.preventDefault(); if (state?.running || submitting || settingsSaving || selectionPending || (!$('prompt').value.trim() && !attachments.length)) return;
    if (toolPicker?.loading) return;
    if (toolPicker) closeToolPicker();
    closePermissionPicker(false);
    submitting = true; renderRunning(); postChat('send', { text: $('prompt').value, images: attachments,
      ...(selectedTools === undefined ? {} : { enabledTools: [...selectedTools] }) });
  });
  $('toolsButton').addEventListener('click', event => toolPicker && !toolPicker.turnId ? closeToolPicker() : openToolPicker(undefined, event.currentTarget));
  $('closeToolPicker').addEventListener('click', closeToolPicker);
  $('refreshTools').addEventListener('click', discoverTools);
  $('enableAllTools').addEventListener('click', () => selectTools(toolPicker.turnId ? toolPicker.catalog.map(tool => tool.name) : undefined));
  $('disableAllTools').addEventListener('click', () => {
    if (toolPicker?.loading) {
      postChat('cancelToolDiscovery'); toolPicker.loading = false;
      renderRunning();
    }
    selectTools([]);
  });
  $('toolPicker').addEventListener('keydown', event => { if (event.key === 'Escape') closeToolPicker(); });
  $('prompt').addEventListener('keydown', event => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); $('composer').requestSubmit(); } });
  $('prompt').addEventListener('input', saveDraft);
  $('prompt').addEventListener('paste', event => { const files = Array.from(event.clipboardData?.files || []); if (files.length) { event.preventDefault(); void addImages(files); } });
  $('composer').addEventListener('dragover', event => event.preventDefault());
  $('composer').addEventListener('drop', event => { event.preventDefault(); void addImages(event.dataTransfer.files); });
  $('attachButton').addEventListener('click', () => $('imageFiles').click());

  // Any click closes the image viewer (Escape closes it natively); closing releases the image.
  $('imageViewer').addEventListener('click', () => $('imageViewer').close());
  $('imageViewer').addEventListener('close', () => { $('imageViewerImage').onload = null; $('imageViewerImage').removeAttribute('src'); });
  $('imageFiles').addEventListener('change', event => { void addImages(event.target.files); event.target.value = ''; });
  $('stopButton').addEventListener('click', () => postChat('stop'));
  $('resetTerminal').addEventListener('click', () => postChat('resetTerminal'));
  $('closeChat').addEventListener('click', () => postChat('closeChat'));
  $('permissionMode').addEventListener('click', () => $('permissionPicker').hidden ? openPermissionPicker() : closePermissionPicker());
  $('closePermissionPicker').addEventListener('click', () => closePermissionPicker());
  $('permissionPicker').addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); closePermissionPicker(); }
  });
  $('permissionPicker').addEventListener('change', event => {
    if (!event.target.matches('input[name="permissionMode"]')) return;
    postChat('permissionMode', { mode: event.target.value });
  });
  $('revokePermissions').addEventListener('click', () => postChat('revokePermissions'));
  function openMarkdownLink(event) {
    if (event.type === 'auxclick' && event.button !== 1) return;
    const file = event.target.closest?.('a.file-link');
    if (file) {
      event.preventDefault();
      post('openFile', { path: file.dataset.filePath,
        ...(file.dataset.fileLine === undefined ? {} : { line: Number(file.dataset.fileLine) }),
        ...(file.dataset.fileColumn === undefined ? {} : { column: Number(file.dataset.fileColumn) }) });
      return;
    }
    const link = event.target.closest?.('.markdown a');
    if (!link) return;
    event.preventDefault();
    const url = safeLinkUrl(link.getAttribute('href'));
    if (url) post('openLink', { url });
  }
  $('messages').addEventListener('click', openMarkdownLink);
  $('messages').addEventListener('auxclick', openMarkdownLink);
  $('newButton').addEventListener('click', () => { setPage('chat'); post('newChat'); });
  $('renameButton').addEventListener('click', () => postChat('renameSession'));
  $('toggleHistory').addEventListener('click', () => { setHistoryExpanded(!historyExpanded); saveDraft(); });

  // The menu button asks the host to show the app menu just below the button.
  $('menuButton').addEventListener('click', () => {
    const rect = $('menuButton').getBoundingClientRect();
    window.aigentMenu.open(rect.left, rect.bottom);
  });

  $('historySearch').addEventListener('input', renderHistory);
  $('settingsButton').addEventListener('click', () => setPage(page === 'settings' ? 'chat' : 'settings'));
  $('configureButton').addEventListener('click', () => setPage('settings'));
  $('closeSettings').addEventListener('click', () => setPage('chat')); $('dismissNotice').addEventListener('click', () => { $('notice').hidden = true; });
  $('keyButton').addEventListener('click', () => {
    if (settingsDirty || settingsSaving) { notice('Save valid profile settings before setting its API key.', true); return; }
    post('setApiKey', { profileId: editingProfileId });
  });
  $('secretButton').addEventListener('click', () => post('setMcpSecret'));
  $('reviewerKeyButton').addEventListener('click', () => post('setReviewerApiKey'));
  function flushSettings() {
    if (settingsSaving || !queuedSettings) return;
    settingsSaving = true;
    const fields = queuedSettings; queuedSettings = undefined;
    renderRunning(); post('saveSettings', fields);
  }
  function saveSettingsForm() {
    if (!state || (state.anyRunning ?? state.running) || submitting) return;
    settingsDirty = true;
    const revision = ++settingsRevision;
    queuedSettings = undefined;
    const form = $('settingsForm');
    const invalid = Array.from(form.elements).find(field => field.validity && !field.validity.valid);
    if (invalid) {
      $('settingsError').hidden = false; $('settingsError').textContent = `Settings not saved: ${invalid.validationMessage}`;
      return;
    }
    try {
      const values = new FormData($('settingsForm')), settings = Object.fromEntries(values.entries());
      const optionalNumber = name => values.get(name) === '' ? null : Number(values.get(name));

      // The profile editor's fields belong to the edited profile, not to the shared settings.
      const profile = profileDrafts.find(profile => profile.id === editingProfileId);
      Object.assign(profile, { name: values.get('profileName'), credentialId: values.get('credentialId'),
        endpointUrl: values.get('endpointUrl'), apiMode: values.get('apiMode'), model: values.get('model'),
        maxContextTokens: optionalNumber('maxContextTokens'), temperature: optionalNumber('temperature'),
        reasoningEffort: values.get('reasoningEffort'), reasoningSummary: form.elements.namedItem('reasoningSummary').checked,
        supportedReasoningEfforts: supportedEfforts() });
      for (const key of PROFILE_FIELDS) delete settings[key];
      settings.modelProfiles = structuredClone(profileDrafts);
      settings.defaultProfileId = values.get('defaultProfileId');
      renderProfileLists(settings.defaultProfileId);

      // Shared settings.
      settings.maxIterations = Number(values.get('maxIterations')); settings.requestTimeoutSeconds = Number(values.get('requestTimeoutSeconds'));
      settings.maxToolResultChars = Number(values.get('maxToolResultChars'));
      settings.reviewerTimeoutSeconds = Number(values.get('reviewerTimeoutSeconds'));
      settings.expandDetails = $('settingsForm').elements.namedItem('expandDetails').checked;
      settings.collapseDetailsOnComplete = $('settingsForm').elements.namedItem('collapseDetailsOnComplete').checked;
      settings.showOtherWorkspaceChats = $('settingsForm').elements.namedItem('showOtherWorkspaceChats').checked;
      settings.permission = JSON.parse(values.get('permission'));
      settings.permissionMode = state.settings.permissionMode;
      const mcp = JSON.parse(values.get('mcpServers'));
      if (!mcp || typeof mcp !== 'object' || Array.isArray(mcp) || Object.keys(mcp).length !== 1
        || !mcp.mcpServers || typeof mcp.mcpServers !== 'object' || Array.isArray(mcp.mcpServers)) {
        throw new Error('Use an object with mcpServers keyed by server name.');
      }
      settings.mcpServers = mcp.mcpServers; $('settingsError').hidden = true;
      queuedSettings = { settings, revision }; flushSettings();
    } catch (error) { $('settingsError').hidden = false; $('settingsError').textContent = `Invalid settings (profiles, MCP, or permissions): ${error.message}`; }
  }

  // Profile navigation saves the current editor before showing another profile's controls.
  $('profileEditor').addEventListener('change', event => {
    const next = event.target.value; event.stopPropagation(); saveSettingsForm();
    if (!$('settingsError').hidden) { $('profileEditor').value = editingProfileId; return; }
    editingProfileId = next; renderProfileLists(); populateProfile();
  });
  $('addProfile').addEventListener('click', () => {
    saveSettingsForm();
    if (!$('settingsError').hidden) return;
    const source = profileDrafts.find(profile => profile.id === editingProfileId), id = `profile-${crypto.randomUUID()}`;
    profileDrafts.push({ ...structuredClone(source), id, credentialId: id, name: 'New model' });
    editingProfileId = id; renderProfileLists(); populateProfile(); saveSettingsForm();
  });
  $('removeProfile').addEventListener('click', () => {
    if (profileDrafts.length < 2) return;
    profileDrafts = profileDrafts.filter(profile => profile.id !== editingProfileId);
    editingProfileId = profileDrafts[0].id;
    const fallback = profileDrafts.some(profile => profile.id === $('defaultProfileId').value) ? $('defaultProfileId').value : editingProfileId;
    renderProfileLists(fallback); populateProfile(); saveSettingsForm();
  });
  $('supportedReasoningEfforts').addEventListener('input', () => syncDefaultEffort());

  // The host acknowledges selections before enabling Send, preventing a stale-profile submission.
  $('modelSelector').addEventListener('change', () => {
    selectionPending = true; renderRunning(); postChat('modelSelection', { profileId: $('modelSelector').value });
  });
  $('effortSelector').addEventListener('change', () => {
    selectionPending = true; renderRunning(); postChat('modelSelection', { profileId: activeProfile().id, effort: $('effortSelector').value });
  });
  $('settingsForm').addEventListener('input', saveSettingsForm);
  $('settingsForm').addEventListener('change', saveSettingsForm);
  $('settingsForm').addEventListener('submit', event => { event.preventDefault(); saveSettingsForm(); });
  host.onMessage(message => {
    switch (message.type) {
      case 'state': {
        const firstState = !state;
        const changedSession = state && state.session.id !== message.session.id, firstMismatch = !state && saved.sessionId && saved.sessionId !== message.session.id;
        if (changedSession && toolPicker) closeToolPicker();
        if (changedSession) closePermissionPicker(false);
        if (changedSession) saveDraft();
        if (state && (JSON.stringify(state.settings.mcpServers) !== JSON.stringify(message.settings.mcpServers)
          || state.bashStatus !== message.bashStatus || state.trusted !== message.trusted)) toolCatalogs.clear();
        state = message; submitting = false; selectionPending = false;
        renderFileChanges();
        approvalCards = state.approvalCards || []; renderApprovals();
        if (changedSession || firstMismatch || !turnNodes.size) { restoreDraft(state.session.id); saveDraft(); }
        if (page !== 'settings' && !settingsDirty) populateSettings(state.settings);
        if (profileDrafts.length) renderProfileKey();
        $('reviewerKeyStatus').textContent = state.reviewerApiKeySet ? 'Reviewer key saved securely' : 'No separate reviewer key';
        $('reviewerKeyButton').textContent = state.reviewerApiKeySet ? 'Change reviewer API key' : 'Set reviewer API key';
        const followRunning = (firstState || changedSession) && state.running;
        renderHistoryActivity(); renderSession(followRunning);
        if (historyExpanded) renderHistory();
        focusApprovals();
        if (toolPicker?.turnId) {
          const turn = state.session.turns.find(turn => turn.id === toolPicker.turnId);
          toolPicker.selection = turn?.enabledTools; toolPicker.catalog = turn?.availableTools ?? [];
          renderToolPicker();
        }
        if (followRunning) scrollBottom(true);
        break;
      }
      case 'fileChanges':
        if (state && state.session.id === message.sessionId) {
          state.fileChanges = message.files;
          renderFileChanges();
        }
        break;
      case 'turnUpdate': {
        if (!state || state.session.id !== message.sessionId) return;
        const turn = state.session.turns.find(turn => turn.id === message.turn.id), nodes = turnNodes.get(message.turn.id);
        if (!turn || !nodes) return; const follow = nearBottom(); Object.assign(turn, message.turn); state.session.usage = message.usage;
        renderParts(turn, nodes.parts); nodes.assistantFooter.replaceChildren(assistantTime(turn)); syncTimers(); renderUsage();
        if (toolPicker?.turnId === turn.id) renderToolPicker();
        if (follow) scrollBottom(); break;
      }
      case 'draft': {
        const sessionId = message.sessionId ?? state?.session.id;
        drafts.set(sessionId, { text: message.text || '', images: message.images || [] });

        // A forked turn's tools become the remembered selection, since they are what will be resent.
        if (message.forked) {
          selectedTools = message.enabledTools === undefined ? undefined : [...message.enabledTools];
          renderToolsButton();
        }
        if (sessionId === state?.session.id) {
          restoreDraft(sessionId); submitting = false; renderAttachments(); renderRunning(); setPage('chat');
        }
        saveDraft(); break;
      }
      case 'chatDeleted': deletedChats.add(message.sessionId); drafts.delete(message.sessionId); saveDraft(); break;
      case 'chatActivity':
        if (state) {
          state.sessions = message.sessions; state.anyRunning = message.anyRunning;
          renderHistoryActivity(); renderRunning();
          if (historyExpanded) renderHistory();
        }
        break;
      case 'showSettings': setPage('settings'); break;
      case 'toolCatalogStatus':
      case 'toolCatalog': {
        if (!toolPicker || message.sessionId !== toolPicker.sessionId || message.requestId !== toolPicker.requestId) break;
        toolPicker.statuses = message.statuses || {};
        if (message.type === 'toolCatalog') {
          toolPicker.loading = false; toolPicker.catalog = message.catalog || [];
          toolCatalogs.set(message.sessionId, toolPicker.catalog);
        }
        renderToolPicker(); renderRunning(); break;
      }
      case 'approvals': approvalCards = message.cards || []; renderApprovals(); break;
      case 'serverStatus': if (state && (!message.sessionId || message.sessionId === state.session.id)) { state.serverStatus = message.serverStatus; state.toolCount = message.toolCount; renderServers(); } break;
      case 'settingsSaved':
        settingsSaving = false;
        // Only the latest successful save resolves settings errors; newer invalid edits remain visible.
        if (message.revision === settingsRevision) {
          settingsDirty = false;
          $('settingsError').hidden = true;

          // Preserve unrelated notices that may have replaced the settings banner.
          if (noticeSource === 'settings') {
            $('notice').hidden = true;
            noticeSource = undefined;
          }
        }

        flushSettings(); renderRunning(); break;
      case 'settingsSaveFailed':
        settingsSaving = false;
        if (message.revision === settingsRevision) {
          $('settingsError').hidden = false; $('settingsError').textContent = `Settings not saved: ${message.text}`;
          if (page !== 'settings') notice(`Settings not saved: ${message.text}`, true, 'settings');
        }
        flushSettings(); renderRunning(); break;
      case 'notice':
        if (!message.sessionId || message.sessionId === state?.session.id) { submitting = false; selectionPending = false; renderRunning(); if (state) renderModelSelectors(); notice(message.text, message.error); }
        break;
    }
  });
  setHistoryExpanded(historyExpanded);
  initLayout();
  renderAttachments(); post('ready');
})();
