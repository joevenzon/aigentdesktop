/* Welcome window: open a folder, reopen a recent one, and set up the first model profile. */
(async () => {
  const $ = id => document.getElementById(id);
  const api = window.aigentWelcome;
  let state = await api.state();

  /** Shows a status line in the setup card; kind is "error", "success", or "hint". */
  const status = (text, kind) => {
    $('setupStatus').textContent = text;
    $('setupStatus').className = kind;
    $('setupStatus').hidden = !text;
  };
  const setupInput = () => ({ endpointUrl: $('endpointUrl').value.trim(), apiMode: $('apiMode').value, model: $('model').value.trim() });

  /** Renders setup and the recent folder list from the main process's state. */
  const render = () => {
    $('version').textContent = `Version ${state.version}`;
    $('setup').hidden = !state.needsSetup;
    $('folders').hidden = state.needsSetup && !!state.folder;
    $('saveButton').textContent = state.folder ? 'Save and open chat' : 'Save';

    // Each recent folder opens on click and can be removed from the list.
    $('recentSection').hidden = !state.recent.length;
    $('recent').replaceChildren(...state.recent.map(folder => {
      const item = document.createElement('li');
      const open = document.createElement('button');
      open.className = 'link open'; open.textContent = folder; open.title = folder;
      open.addEventListener('click', () => api.openRecent(folder));
      const remove = document.createElement('button');
      remove.className = 'remove'; remove.textContent = '×'; remove.title = 'Remove from list';
      remove.setAttribute('aria-label', `Remove ${folder} from recent folders`);
      remove.addEventListener('click', async () => { state = await api.removeRecent(folder); render(); });
      item.append(open, remove);
      return item;
    }));
  };

  // Folder actions are handled entirely by the main process.
  $('openFolder').addEventListener('click', () => api.openFolder());

  // The connection test lists the endpoint's models and costs no tokens.
  $('testButton').addEventListener('click', async () => {
    $('testButton').disabled = true;
    status('Testing…', 'hint');
    try {
      const result = await api.testConnection(setupInput(), $('apiKey').value);
      status(result.message, result.ok ? (result.warning ? 'hint' : 'success') : 'error');
    } finally { $('testButton').disabled = false; }
  });

  // Saving writes the profile to user settings and the key to encrypted storage.
  $('setupForm').addEventListener('submit', async event => {
    event.preventDefault();
    $('saveButton').disabled = true;
    try {
      const result = await api.saveProfile(setupInput(), $('apiKey').value);
      if (!result.ok) { status(result.message, 'error'); return; }
      $('apiKey').value = '';
      status('', 'hint');
      state = result.state;
      render();
    } finally { $('saveButton').disabled = false; }
  });

  render();
  (state.needsSetup ? $('model') : $('openFolder')).focus();
})();
