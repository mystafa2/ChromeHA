import RFB from './novnc/core/rfb.js';
import {mount} from './extras.js';

const $ = id => document.getElementById(id);
const root = document.documentElement;
const screen = $('screen'), text = $('text'), pad = $('pad');
const clamp = (x, min, max) => Math.max(min, Math.min(x, max));
let rfb, info = {}, mounted = false, connected = false, generation = 0;
let retryTimer, idleTimer, stableTimer, timeout, resizeTimer, toastTimer;
let attempts = 0, lastSize = '', clipboard = '', paused = false;
const delays = [1, 2, 4, 8, 16];

function notify(message) {
  const toast = $('toast');
  toast.textContent = message;
  if (toast.showPopover) toast.showPopover();
  else toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    if (toast.hidePopover) toast.hidePopover();
    else toast.hidden = true;
  }, 3200);
}
if (!$('toast').showPopover) $('toast').hidden = true;

function status(label, state) {
  $('status').dataset.state = state;
  $('status').title = `${label} · Діагностика`;
  $('status').setAttribute('aria-label', $('status').title);
  $('state').textContent = label;
  $('notice').hidden = connected;
  $('retry').hidden = state !== 'off';
  diagnostics();
}

const ctrl = [0xffe3, 'ControlLeft'], alt = [0xffe9, 'AltLeft'];
const shortcuts = {
  back: [0xff51, 'ArrowLeft', alt], forward: [0xff53, 'ArrowRight', alt],
  reload: [114, 'KeyR', ctrl], tab: [116, 'KeyT', ctrl], location: [108, 'KeyL', ctrl],
  plus: [61, 'Equal', ctrl], minus: [45, 'Minus', ctrl], reset: [48, 'Digit0', ctrl],
  copy: [99, 'KeyC', ctrl], paste: [118, 'KeyV', ctrl], enter: [0xff0d, 'Enter'],
  erase: [0xff08, 'Backspace'], tabKey: [0xff09, 'Tab'], escape: [0xff1b, 'Escape']
};
function ready() {
  if (!connected) notify('Немає з’єднання з Chromium');
  return connected;
}
function sendShortcut(name) {
  if (!Object.hasOwn(shortcuts, name) || !ready()) return false;
  const [sym, code, mod] = shortcuts[name];
  if (mod) rfb.sendKey(...mod, true);
  try { rfb.sendKey(sym, code); }
  finally { if (mod) rfb.sendKey(...mod, false); }
  return true;
}
function type(value) {
  for (const char of value.replace(/\r\n?/g, '\n')) {
    if (char === '\n') sendShortcut('enter');
    else if (char === '\t') sendShortcut('tabKey');
    else {
      const cp = char.codePointAt(0);
      if (cp >= 32 && cp !== 127) rfb.sendKey(cp < 256 ? cp : 0x01000000 | cp);
    }
  }
}
function openUrl(value) {
  let url;
  try {
    if (typeof value !== 'string' || !/^https?:\/\/[^/\s]/i.test(value.trim()) || /[\x00-\x1f\x7f\\]/.test(value)) throw Error();
    url = new URL(value.trim());
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.href.length > 4096) throw Error();
  } catch {
    notify('Введіть адресу з https:// або http:// без логіна й пароля');
    return false;
  }
  if (!sendShortcut('location')) return false;
  type(url.href);
  sendShortcut('enter');
  $('url').value = '';
  rfb.focus();
  return true;
}
$('address').onsubmit = e => { e.preventDefault(); openUrl($('url').value); };
for (const name of ['back', 'forward', 'reload', 'tab']) {
  $(name).onclick = () => { if (sendShortcut(name)) rfb.focus(); };
}
document.querySelectorAll('.panel [data-key]').forEach(button => {
  button.onclick = () => sendShortcut(button.dataset.key);
});

// Only explicit display preferences are stored; never serialize a status response.
const preferences = ['theme', 'quality', 'size', 'idle'];
function saved(id) {
  try { return localStorage.getItem('chromeha.ui.' + id); } catch { return null; }
}
for (const id of preferences) {
  const select = $(id), value = saved(id);
  if ([...select.options].some(o => o.value === value)) select.value = value;
  select.onchange = () => {
    try { localStorage.setItem('chromeha.ui.' + id, select.value); } catch { /* private context */ }
    root.dataset.theme = $('theme').value;
    applyQuality();
    if (id === 'size') scheduleResize();
  };
}
root.dataset.theme = $('theme').value;
function applyQuality() {
  if (!rfb) return;
  const net = navigator.connection;
  const slow = net?.saveData || /2g/.test(net?.effectiveType) || net?.rtt > 450;
  const base = Number.isFinite(+info.quality) ? clamp(Math.round(+info.quality), 0, 9) : 7;
  const adaptive = Math.min(base, slow ? 3 : net?.effectiveType === '3g' || net?.rtt > 200 ? 5 : 9);
  rfb.qualityLevel = $('quality').value === 'auto' ? adaptive : +$('quality').value;
  rfb.compressionLevel = rfb.qualityLevel < 5 ? 6 : 2;
  diagnostics();
}
navigator.connection?.addEventListener('change', applyQuality);

function scheduleResize() {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(resize, 350);
}
async function resize() {
  const mode = $('size').value, id = generation;
  if (!connected || document.hidden || !info.auto_window_size || mode === 'keep' || !screen.clientWidth || !screen.clientHeight) return;
  // Scale both axes together to stay within the gateway's framebuffer limits.
  const w = screen.clientWidth, h = screen.clientHeight;
  const ratio = Math.min(3840/w, 2160/h, Math.max(1, 640/w, 480/h));
  const [width, height] = mode === 'auto'
    ? [clamp(Math.round(w*ratio), 640, 3840), clamp(Math.round(h*ratio), 480, 2160)]
    : mode.split('×').map(Number);
  const body = JSON.stringify({width, height});
  if (body === lastSize) return;
  lastSize = body;
  try {
    const response = await fetch('./api/resize', {method:'POST', body,
      headers:{'Content-Type':'application/json', 'X-ChromeHA':'1'}, signal:AbortSignal.timeout(8000)});
    if (!response.ok) throw Error();
  } catch {
    if (generation === id && lastSize === body) {
      lastSize = '';
      notify('Розмір не змінено. Зображення вписано у вікно.');
    }
  }
}
new ResizeObserver(scheduleResize).observe(screen);

async function readStatus(id, authenticate = false) {
  const response = await fetch('./api/status', {cache:'no-store', signal:AbortSignal.timeout(8000)});
  if (!response.ok) throw Error();
  const data = await response.json();
  if (id !== generation) return;
  const {version, chromium_version, browser, quality, auto_window_size, cpu, memory_mb, language, refresh_seconds, incognito, kiosk} = data;
  if (authenticate && !saved('quality')) {
    $('quality').value = ({low:'3', balanced:'6', high:'9'})[quality] || 'auto';
  }
  info = {version, chromium_version, browser, quality, auto_window_size, cpu, memory_mb, language, refresh_seconds, incognito, kiosk};
  $('size').disabled = !auto_window_size;
  if (!auto_window_size) $('size').value = 'keep';
  root.dataset.kiosk = String(Boolean(kiosk));
  diagnostics();
  if (authenticate) return data.password;
}
function initExtras() {
  if (mounted) return;
  mounted = true;
  try { mount({openUrl,sendShortcut,notify}); }
  catch { notify('Не вдалося відкрити додаткові інструменти'); }
}
function stop() {
  generation++;
  for (const timer of [retryTimer, timeout, stableTimer, resizeTimer]) clearTimeout(timer);
  connected = false;
  clipboard = lastSize = '';
  text.value = '';
  gesture = null;
  const previous = rfb;
  rfb = null;
  previous?.disconnect();
}
function failed(id) {
  if (id !== generation) return;
  stop();
  if (document.hidden) return pause();
  if (attempts >= delays.length) return status('Не вдалося підключитися', 'off');
  const seconds = delays[attempts++];
  status(`Повтор через ${seconds} с · ${attempts}/${delays.length}`, 'off');
  retryTimer = setTimeout(connect, seconds * 1000);
}
async function connect() {
  stop();
  paused = false;
  const id = generation;
  status('Підключення…', 'wait');
  try {
    let password = await readStatus(id, true);
    if (id !== generation) return;
    const socket = new URL('websockify',location.href);
    socket.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    rfb = new RFB(screen, socket.href, {credentials:{password}});
    password = undefined;
    rfb.scaleViewport = true;
    rfb.resizeSession = false;
    rfb.background = 'transparent';
    applyQuality();
    timeout = setTimeout(() => failed(id), 15000);
    rfb.addEventListener('connect', () => {
      if (id !== generation) return;
      clearTimeout(timeout);
      connected = true;
      stableTimer = setTimeout(() => { attempts = 0; }, 30000);
      status('Підключено', 'on');
      scheduleResize();
    });
    for (const event of ['disconnect', 'securityfailure', 'credentialsrequired']) {
      rfb.addEventListener(event, () => failed(id));
    }
    rfb.addEventListener('clipboard', e => {
      if (id === generation) clipboard = (e.detail.text || '').slice(0, 4096);
    });
  } catch { failed(id); }
}
function restart() { attempts = 0; connect(); }
function pause() { stop(); paused = true; status('З’єднання призупинено', 'off'); }
function visibility() {
  clearTimeout(idleTimer);
  if (document.hidden) {
    if (+$('idle').value) idleTimer = setTimeout(pause, +$('idle').value * 1000);
  } else if (paused) restart();
  else scheduleResize();
}
document.addEventListener('visibilitychange', visibility);
window.addEventListener('pagehide', pause);
window.addEventListener('pageshow', e => { if (e.persisted) visibility(); });
$('retry').onclick = restart;
$('restart').onclick = () => { $('prefs').close(); restart(); };

function diagnostics() {
  const metric = (value, unit) => value == null ? '—' : `${value} ${unit}`;
  const rows = {
    'З’єднання': $('state').textContent,
    'Браузер': ({starting:'Запуск…', restarting:'Перезапуск…', running:'Працює', retry:'Збій, повтор через 5 с', failed:'Зупинено після збою'})[info.browser?.state] ?? '—',
    ...(info.browser?.exit_code != null ? {'Код виходу':String(info.browser.exit_code)} : {}), 'ChromeHA': info.version, 'Chromium': info.chromium_version, 'Процесор': metric(info.cpu, '%'),
    'Пам’ять': metric(info.memory_mb, 'МБ'), 'Мова': info.language,
    'Режим': [info.incognito && 'Інкогніто', info.kiosk && 'Кіоск'].filter(Boolean).join(', ') || 'Звичайний',
    'Автооновлення': info.refresh_seconds ? `${info.refresh_seconds} с` : 'Вимкнено',
    'Вікно': `${screen.clientWidth} × ${screen.clientHeight}`, 'Якість': rfb ? `${rfb.qualityLevel}/9` : '—'
  };
  $('stats').replaceChildren();
  for (const [label, value] of Object.entries(rows)) {
    const dt = document.createElement('dt'), dd = document.createElement('dd');
    dt.textContent = label; dd.textContent = value ?? '—';
    $('stats').append(dt, dd);
  }
}
let lastBrowserState;
async function checkBrowser() {
  if (document.hidden || paused) return;
  try {
    await readStatus(generation);
    const state = info.browser?.state;
    if (state === 'failed' && lastBrowserState !== state && !$('diag').open) $('status').click();
    if (state === 'running') $('restartNote').textContent = '';
    lastBrowserState = state;
  } catch { /* Connection recovery is handled by the VNC client. */ }
}
setInterval(checkBrowser, 5000);
$('restartBrowser').onclick = async () => {
  if (info.browser?.state === 'running' && !confirm('Перезапустити Chromium? Незбережені зміни у вкладках можуть зникнути.')) return;
  $('restartBrowser').disabled = true;
  try {
    const response = await fetch('./api/restart', {method:'POST',headers:{'X-ChromeHA':'1'},signal:AbortSignal.timeout(8000)});
    $('restartNote').textContent = response.ok ? 'Запит прийнято. Очікуємо запуску…' : (await response.json()).error || 'Не вдалося перезапустити';
  } catch { $('restartNote').textContent = 'Немає відповіді від служби запуску'; }
  finally { setTimeout(() => { $('restartBrowser').disabled = false; }, 10000); }
};
$('refresh').onclick = async () => {
  $('refresh').disabled = true;
  try { await readStatus(generation); applyQuality(); }
  catch { notify('Не вдалося оновити показники'); }
  finally { $('refresh').disabled = false; }
};
$('settings').onclick = () => $('prefs').showModal();
$('status').onclick = $('inspect').onclick = () => {
  $('prefs').close(); diagnostics(); $('diag').showModal(); $('refresh').click();
};
$('keyboard').onclick = () => { $('typing').showModal(); text.focus(); };
$('typing').onclose = () => { text.value = ''; };
document.querySelectorAll('.panel [data-close]').forEach(button => {
  button.onclick = () => button.closest('dialog').close();
});
$('full').onclick = $('expand').onclick = async () => {
  $('prefs').close();
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await root.requestFullscreen();
  } catch { notify('Повноекранний режим недоступний у цьому вікні'); }
};
document.addEventListener('fullscreenchange', () => {
  const label = document.fullscreenElement ? 'Вийти з повного екрана' : 'На весь екран';
  $('expand').textContent = $('full').title = label;
  $('full').setAttribute('aria-label', label);
});

let upper = false;
function keyboard() {
  $('letters').replaceChildren();
  for (const letters of ['йцукенгшщзхї','фівапролджєґ','ячсмитьбюʼ.,','⇧ ⌫']) {
    const row = document.createElement('div');
    for (const letter of letters) {
      const button = document.createElement('button');
      const char = upper ? letter.toUpperCase() : letter;
      button.textContent = char === ' ' ? 'Пробіл' : char;
      if (char === ' ') button.className = 'space';
      if (char === '⇧') button.setAttribute('aria-pressed', String(upper));
      button.onpointerdown = e => e.preventDefault();
      button.onclick = () => {
        if (char === '⇧') { upper = !upper; keyboard(); return; }
        let start = text.selectionStart;
        if (char === '⌫' && start === text.selectionEnd && start) start -= [...text.value.slice(0,start)].pop().length;
        if (char === '⌫' || text.value.length < text.maxLength) text.setRangeText(char === '⌫' ? '' : char, start, text.selectionEnd, 'end');
      };
      row.append(button);
    }
    $('letters').append(row);
  }
}
keyboard();
$('receive').onclick = () => {
  if (clipboard) text.value = clipboard;
  else notify('Від Chromium ще не отримано тексту');
};
$('copyLocal').onclick = async () => {
  try { await navigator.clipboard.writeText(text.value); notify('Скопійовано'); }
  catch { text.select(); notify('Скопіюйте виділений текст вручну'); }
};
$('pasteRemote').onclick = $('typeText').onclick = e => {
  if (!ready() || !text.value) return;
  if (e.currentTarget === $('typeText')) type(text.value);
  else { rfb.clipboardPasteFrom(text.value); sendShortcut('paste'); }
  $('typing').close(); rfb.focus();
};

// Direct mode leaves pinch zoom, two-finger scroll and dragging to noVNC.
// The optional relative pad dispatches canvas mouse events in CSS pixels.
let x = 0, y = 0, gesture = null;
function mouse(kind, button = 0) {
  const canvas = screen.querySelector('canvas');
  if (!canvas || !connected) return;
  const rect = canvas.getBoundingClientRect(), area = pad.getBoundingClientRect();
  x = clamp(x, rect.left, rect.right - 1); y = clamp(y, rect.top, rect.bottom - 1);
  $('cursor').style.left = `${x - area.left}px`;
  $('cursor').style.top = `${y - area.top}px`;
  canvas.dispatchEvent(new MouseEvent(kind, {clientX:x, clientY:y, button, bubbles:true,
    cancelable:true, buttons:kind === 'mousedown' ? (button === 2 ? 2 : 1) : 0}));
}
$('pointer').onclick = $('padToggle').onclick = () => {
  if (!ready()) return;
  $('prefs').close();
  pad.hidden = !pad.hidden;
  for (const button of [$('pointer'), $('padToggle')]) button.setAttribute('aria-pressed', String(!pad.hidden));
  if (!pad.hidden) {
    const rect = pad.getBoundingClientRect();
    x = rect.left + rect.width / 2; y = rect.top + rect.height / 2;
    mouse('mousemove');
  }
  notify(pad.hidden ? 'Прямий дотик' : 'Сенсорна панель');
};
pad.oncontextmenu = e => e.preventDefault();
pad.onpointerdown = e => {
  if (!e.isPrimary) { gesture = null; return; }
  pad.setPointerCapture(e.pointerId);
  gesture = {id:e.pointerId, x:e.clientX, y:e.clientY, start:e.timeStamp, distance:0};
};
pad.onpointermove = e => {
  if (gesture?.id !== e.pointerId) return;
  const dx = e.clientX - gesture.x, dy = e.clientY - gesture.y;
  gesture.distance += Math.hypot(dx,dy);
  gesture.x = e.clientX; gesture.y = e.clientY;
  x += dx; y += dy; mouse('mousemove');
};
pad.onpointerup = e => {
  if (gesture?.id !== e.pointerId) return;
  if (gesture.distance < 7) {
    const button = e.timeStamp - gesture.start > 500 || e.button === 2 ? 2 : 0;
    mouse('mousedown', button); mouse('mouseup', button);
  }
  gesture = null;
};
pad.onpointercancel = () => { gesture = null; };
initExtras();
connect();
visibility();
