/* Prompt window: shows one text prompt or one list from the main process and returns the answer. */
(async () => {
  const $ = id => document.getElementById(id);
  const request = await window.aigentPrompt.request();
  let answered = false;
  let selected = 0;

  /** Sends the answer once; later calls are ignored. */
  const finish = answer => {
    if (answered) return;
    answered = true;
    window.aigentPrompt.done(answer);
  };

  // Fill in the shared heading.
  $('title').textContent = request.title || '';
  $('message').textContent = request.prompt || request.placeHolder || '';
  $('message').hidden = !$('message').textContent;

  if (request.kind === 'input') {
    // Text prompt: optional password masking, initial value, and validation on every change.
    const input = $('input');
    input.hidden = false;
    input.type = request.password ? 'password' : 'text';
    input.value = request.value || '';
    input.select();
    input.focus();
    input.addEventListener('input', async () => {
      const error = await window.aigentPrompt.validate(input.value);
      $('error').textContent = error || '';
      $('error').hidden = !error;
    });
    $('form').addEventListener('submit', async event => {
      event.preventDefault();
      const error = await window.aigentPrompt.validate(input.value);
      if (error) { $('error').textContent = error; $('error').hidden = false; return; }
      finish(input.value);
    });
  } else {
    // List prompt: arrow keys move the selection; Enter or a click chooses an item.
    const list = $('list');
    list.hidden = false;
    $('ok').textContent = 'Choose';
    const render = () => {
      list.replaceChildren(...request.items.map((item, index) => {
        const row = document.createElement('li');
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', String(index === selected));
        row.textContent = item.label;
        if (item.description) {
          const description = document.createElement('span');
          description.className = 'hint';
          description.textContent = item.description;
          row.append(description);
        }
        row.addEventListener('click', () => { selected = index; render(); });
        row.addEventListener('dblclick', () => finish(index));
        return row;
      }));
    };
    render();
    document.addEventListener('keydown', event => {
      if (event.key === 'ArrowDown') { selected = Math.min(request.items.length - 1, selected + 1); render(); event.preventDefault(); }
      if (event.key === 'ArrowUp') { selected = Math.max(0, selected - 1); render(); event.preventDefault(); }
    });
    $('ok').focus();
    $('form').addEventListener('submit', event => { event.preventDefault(); finish(selected); });
  }

  // Cancel by button or Escape.
  $('cancel').addEventListener('click', () => finish(undefined));
  document.addEventListener('keydown', event => { if (event.key === 'Escape') finish(undefined); });
})();
