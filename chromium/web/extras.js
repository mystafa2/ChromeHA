const el = (tag, cls = '', text = '') => {
  const node = document.createElement(tag);
  node.className = cls;
  node.textContent = text;
  return node;
};

function button(text, action, cls = '', label = text) {
  const b = el('button', cls, text);
  b.type = 'button';
  if (label !== text) {
    b.title = label;
    b.setAttribute('aria-label', label);
  }
  b.onclick = action;
  return b;
}

function site(url) {
  try {
    const parsed = new URL(url);
    if (/^https?:\/\//i.test(url) && !parsed.username && !parsed.password) return parsed.host;
  } catch { /* Invalid URLs stay editable but cannot be opened. */ }
  return '';
}

async function request(path, method = 'GET', body) {
  const headers = {};
  if (method !== 'GET') headers['X-ChromeHA'] = '1';
  if (body !== undefined) headers['Content-Type'] = method === 'PUT' ? 'application/json' : 'application/octet-stream';
  const response = await fetch(`api/${path}`, { method, headers, body, cache: 'no-store' })
    .catch(() => { throw new Error('Немає зв’язку із сервером.'); });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(data?.error || `Помилка сервера (${response.status})`);
  }
  return response;
}

function size(bytes) {
  const units = ['Б', 'КіБ', 'МіБ', 'ГіБ', 'ТіБ'];
  let i = 0;
  while (bytes >= 1024 && i < units.length - 1) { bytes /= 1024; i++; }
  return `${bytes.toLocaleString('uk-UA', { maximumFractionDigits: 1 })} ${units[i]}`;
}

export function mount({ openUrl, sendShortcut, notify }) {
  if (document.querySelector('dialog.cha-extras')) return;
  const link = el('link');
  link.rel = 'stylesheet';
  link.href = new URL('./extras.css', import.meta.url).href;
  document.head.append(link);

  const dialog = el('dialog', 'cha-extras');
  dialog.lang = 'uk';
  const header = el('div', 'cx-head');
  const heading = el('h2');
  heading.id = 'cx-heading';
  heading.tabIndex = -1;
  dialog.setAttribute('aria-labelledby', heading.id);
  const close = button('×', () => dialog.close(), 'cx-square', 'Закрити');
  const panel = el('div', 'cx-panel');
  const message = el('div', 'cx-message');
  message.setAttribute('role', 'status');
  header.append(heading, close);
  dialog.append(header, panel, message);
  document.body.append(dialog);
  // Keep typing inside the dialog out of the remote keyboard bridge.
  for (const type of ['keydown', 'keypress', 'keyup']) {
    dialog.addEventListener(type, event => event.stopPropagation());
  }
  dialog.onclick = event => {
    if (event.target !== dialog) return;
    const r = dialog.getBoundingClientRect();
    if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) dialog.close();
  };

  let revision = 0;
  let pending;
  let tiles = [];
  let files = [];

  function view(title, ...children) {
    revision++;
    heading.textContent = title;
    message.textContent = '';
    panel.inert = false;
    panel.replaceChildren(...children);
    panel.scrollTop = 0;
    if (!dialog.open) dialog.showModal();
    heading.focus({ preventScroll: true });
  }

  function feedback(text, error = false) {
    message.classList.toggle('cx-error', error);
    message.textContent = text;
  }

  // A close never cancels a write. On reopening, wait before fetching fresh data.
  async function run(label, task, done) {
    const current = revision;
    panel.inert = true;
    feedback(label);
    try {
      const result = await task();
      if (current === revision && dialog.open) {
        feedback('');
        done(result);
      }
    } catch (error) {
      if (current === revision && dialog.open) feedback(error.message, true);
      else notify?.(error.message);
    } finally {
      if (current === revision) panel.inert = false;
    }
  }

  function load(kind, success = '') {
    const home = kind === 'tiles';
    view(home ? 'Швидкий доступ' : 'Файли', button('Повторити', () => load(kind)));
    run('Завантаження…', async () => {
      await pending?.catch(() => {});
      const data = await (await request(kind)).json();
      if (!Array.isArray(data)) throw new Error('Невірна відповідь сервера.');
      return data;
    }, data => {
      if (home) { tiles = data; showTiles(); }
      else { files = data; showFiles(); }
      feedback(success);
    });
  }

  function write(path, method, body, done) {
    run('Збереження…', () => (pending = request(path, method, body)), done);
  }

  function confirmAction(title, name, action, cancel, verb = 'Видалити') {
    const actions = el('div', 'cx-actions');
    actions.append(button('Скасувати', cancel), button(verb, action, 'cx-danger'));
    view(title, el('p', '', name), actions);
  }

  function save(next, manage, focusIndex) {
    if (next.some(tile => !site(tile.url))) return feedback('Перевірте адреси плиток. Дозволено лише HTTP та HTTPS.', true);
    write('tiles', 'PUT', JSON.stringify(next), () => {
      tiles = next;
      showTiles(manage, focusIndex);
      feedback('Зміни збережено');
    });
  }

  function showTiles(manage = false, focusIndex) {
    const bar = el('div', 'cx-actions');
    bar.append(button('＋ Додати', () => edit(tiles.length, manage), 'cx-primary'));
    if (tiles.length || manage) bar.append(button(manage ? 'Готово' : 'Упорядкувати', () => showTiles(!manage)));
    if (!manage) bar.append(button('Файли', () => load('files'), 'cx-last'));
    const list = el('div', manage ? 'cx-list' : 'cx-grid');
    tiles.forEach(({ title, url, icon }, i) => {
      const host = site(url);
      const item = button('', () => {
        if (manage || !host) return edit(i, manage);
        dialog.close();
        openUrl(url);
      }, 'cx-tile');
      const badge = el('span', 'cx-badge', icon || Array.from(title)[0] || '↗');
      badge.setAttribute('aria-hidden', 'true');
      const info = el('span', 'cx-info');
      info.append(el('strong', '', title), el('small', '', host || 'Виправити адресу'));
      item.title = manage ? `Редагувати: ${title}` : url;
      item.append(badge, info);
      if (!manage) return list.append(item);
      const row = el('div', 'cx-row');
      row.append(item);
      for (const delta of [-1, 1]) {
        const j = i + delta;
        const move = button(delta < 0 ? '↑' : '↓', () => {
          const next = tiles.slice();
          [next[i], next[j]] = [next[j], next[i]];
          save(next, true, j);
        }, 'cx-square', `${delta < 0 ? 'Вище' : 'Нижче'}: ${title}`);
        move.disabled = j < 0 || j >= tiles.length;
        row.append(move);
      }
      row.append(button('✎', () => edit(i, true), 'cx-square', `Редагувати: ${title}`));
      list.append(row);
    });
    view(manage ? 'Порядок плиток' : 'Швидкий доступ', bar,
      tiles.length ? list : el('p', 'cx-empty', 'Додайте першу плитку, щоб відкривати сайт одним дотиком.'));
    list.children[focusIndex]?.querySelector('button')?.focus();
  }

  function edit(index, manage) {
    const tile = tiles[index];
    const form = el('form');
    form.noValidate = true;
    function field(label, value, placeholder, type = 'text') {
      const wrapper = el('label', '', label);
      const input = el('input');
      input.type = type;
      input.autocomplete = 'off';
      input.placeholder = placeholder;
      input.value = value || '';
      wrapper.append(input);
      form.append(wrapper);
      return input;
    }
    const title = field('Назва', tile?.title, 'Назва сайту');
    const url = field('Адреса', tile?.url, 'https://example.org', 'url');
    const icon = field('Значок · емодзі або літери', tile?.icon, '★');
    icon.maxLength = 16;
    const choices = el('div', 'cx-actions');
    for (const symbol of ['🏠', '⭐', '🎵', '📺', '🌐', '📚']) {
      choices.append(button(symbol, () => { icon.value = symbol; icon.focus(); }, 'cx-square', `Значок ${symbol}`));
    }
    const actions = el('div', 'cx-actions');
    const back = () => showTiles(manage, index);
    const submit = button('Зберегти', null, 'cx-primary');
    submit.type = 'submit';
    actions.append(submit, button('Скасувати', back));
    if (tile) actions.append(button('Видалити', () => confirmAction('Видалити плитку?', tile.title,
      () => save(tiles.filter((_, i) => i !== index), manage), () => edit(index, manage)), 'cx-danger cx-last'));
    form.append(choices, actions);
    form.onsubmit = event => {
      event.preventDefault();
      if (panel.inert) return;
      if (!title.value.trim()) { title.focus(); return feedback('Введіть назву.', true); }
      if (!site(url.value.trim())) { url.focus(); return feedback('Введіть адресу HTTP або HTTPS без логіна й пароля.', true); }
      const next = tiles.slice();
      next[index] = { title: title.value.trim(), url: url.value.trim(), icon: icon.value.trim() };
      save(next, manage, index);
    };
    view(tile ? 'Редагувати плитку' : 'Нова плитка', form);
    title.focus();
  }

  function filePath(name) { return `files?name=${encodeURIComponent(name)}`; }

  function download(name) {
    run('Підготовка файлу…', async () => (await request(filePath(name))).blob(), blob => {
      const a = el('a');
      a.href = URL.createObjectURL(blob);
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    });
  }

  function showFiles() {
    const input = el('input');
    input.type = 'file';
    input.hidden = true;
    input.onchange = () => {
      const file = input.files[0];
      input.value = '';
      if (!file) return;
      if (file.size > 50 * 1024 * 1024) return feedback('Файл перевищує 50 МіБ.', true);
      const upload = () => write(filePath(file.name), 'POST', file, () => load('files', 'Файл передано'));
      if (files.some(f => f.name === file.name)) return feedback('Такий файл уже є. Виберіть іншу назву або видаліть попередній файл.', true);
      else upload();
    };
    const bar = el('div', 'cx-actions');
    bar.append(button('↑ Передати файл', () => input.click(), 'cx-primary'), input,
      el('small', '', 'до 50 МіБ'), button('↻', () => load('files'), 'cx-square cx-last', 'Оновити список'));
    const list = el('div', 'cx-list');
    for (const { name, size: bytes, mtime } of files) {
      const row = el('div', 'cx-row');
      const info = el('div', 'cx-info');
      const date = new Date(mtime * 1000).toLocaleString('uk-UA', { dateStyle: 'short', timeStyle: 'short' });
      info.append(el('strong', '', name), el('small', '', `${size(bytes)} · ${date}`));
      row.append(info, button('↓', () => download(name), 'cx-square', `Завантажити: ${name}`),
        button('×', () => confirmAction('Видалити файл?', name,
          () => write(filePath(name), 'DELETE', undefined, () => load('files', 'Файл видалено')), showFiles),
        'cx-square cx-danger', `Видалити: ${name}`));
      list.append(row);
    }
    view('Файли', bar, files.length ? list : el('p', 'cx-empty', 'Тут ще немає файлів.'));
  }

  document.querySelector('#home')?.addEventListener('click', () => load('tiles'));
  document.querySelector('#files')?.addEventListener('click', () => load('files'));
  request('status').then(r => r.json()).catch(() => ({})).then(status => {
    if (!revision && !status?.kiosk && status?.show_home !== false) load('tiles');
  });
}
