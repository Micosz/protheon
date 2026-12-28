import { createBook } from './book.js';
import { renderText } from './render.js';

const $ = (id) => document.getElementById(id);
const names = { user: 'คุณ', claude: 'Claude', codex: 'Codex' };
const models = { claude: [['opus', 'Opus'], ['sonnet', 'Sonnet'], ['haiku', 'Haiku'], ['fable', 'Fable']], codex: [] };
const efforts = { low: 'คิดเร็ว', medium: 'คิดปานกลาง', high: 'คิดละเอียด', xhigh: 'คิดละเอียดมาก', max: 'คิดสุดกำลัง' };
const tools = {
  Read: 'อ่าน', Glob: 'หาไฟล์', Grep: 'ค้นในไฟล์', WebSearch: 'ค้นเว็บ', Edit: 'แก้', Write: 'เขียน', NotebookEdit: 'แก้',
};
const native = window.webkit?.messageHandlers?.samut; // Only inside Samut.app.
const active = (run) => run?.status === 'running' || run?.status === 'queued';
let current = null; // The open chat, as sent by GET /api/chats/:id. Null on the first page.
let draft = { folder: '', network: false, files: [] }; // For the chat that the first message will create.
let chats = [];
let agents = [];
let agent = 'claude';
let readOnly = false;
let sending = false;
let stream = null;
let loading = 0;
let lastEvent = 0;
const changes = new Map(); // File lists already loaded, by run ID.

function element(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function showProblem(message) {
  $('problem').textContent = message;
  $('problem').hidden = !message;
}

async function api(method, path, body, headers) {
  let response;
  try {
    response = await fetch(`/api/${path}`, { method, headers, body: body instanceof Blob ? body : body && JSON.stringify(body) });
  } catch {
    throw new Error('ติดต่อ Samut ไม่ได้ ตรวจว่ายังเปิดอยู่');
  }
  const data = await response.json();
  if (response.status === 401) {
    stream?.close();
    $('app').hidden = true;
    $('signed-out').hidden = false;
  }
  if (!response.ok) throw new Error(data.error.message);
  return data;
}

/** Runs an action and shows its error, instead of losing it. */
const guard = (action) => async (...args) => {
  showProblem('');
  try {
    await action(...args);
  } catch (error) {
    showProblem(error.message);
  }
};

/** For background work: the next try will do. */
function guardQuietly(action) {
  return () => action().catch(() => {});
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch { // Not every browser allows it on 127.0.0.1.
    const area = element('textarea', { value: text });
    document.body.append(area);
    area.select();
    document.execCommand('copy');
    area.remove();
  }
  $('live').textContent = 'คัดลอกแล้ว';
}

function copyButton(read, label = 'คัดลอก') {
  const button = element('button', { type: 'button', className: 'quiet', textContent: label });
  button.addEventListener('click', guard(async () => {
    await copy(read());
    button.textContent = 'คัดลอกแล้ว';
    setTimeout(() => { button.textContent = label; }, 1500);
  }));
  return button;
}

/* The list of chats */

const ages = [[0, 'วันนี้'], [1, 'เมื่อวาน'], [7, '7 วันที่ผ่านมา'], [30, '30 วันที่ผ่านมา'], [Infinity, 'เก่ากว่านั้น']];
function groupOf(chat) {
  if (chat.starred) return 'ติดดาว';
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(chat.updatedAt).setHours(0, 0, 0, 0)) / 86_400_000);
  return ages.find(([limit]) => days <= limit)[1];
}

let searches = 0;
async function loadChats() {
  const request = ++searches;
  const query = $('search').value.trim();
  const { chats: found } = await api('GET', `chats${query ? `?q=${encodeURIComponent(query)}` : ''}`);
  if (request !== searches) return;
  if (!query) chats = found;
  const groups = new Map();
  for (const chat of [...found.filter((item) => item.starred), ...found.filter((item) => !item.starred)]) {
    const button = element('button', { type: 'button' }, element('span', { textContent: chat.title }));
    if (chat.id === current?.chat.id) button.setAttribute('aria-current', 'true');
    if (chat.active) button.append(element('i', { className: 'fold', title: 'กำลังทำงาน', role: 'img', ariaLabel: 'กำลังทำงาน' }));
    button.addEventListener('click', guard(() => openChat(chat.id)));
    const name = groupOf(chat);
    groups.set(name, [...groups.get(name) ?? [], element('li', {}, button)]);
  }
  $('chats').replaceChildren(...[...groups].map(([name, items]) => element('section', {}, element('h2', { textContent: name }), element('ul', {}, ...items))));
  if (!found.length) $('chats').append(element('p', { className: 'notice', textContent: query ? 'ไม่พบแชตที่มีคำนี้' : 'ยังไม่มีแชต' }));
}

/* One answer */

function commandNode({ command, exitCode, output }) {
  const state = exitCode === undefined ? 'กำลังรัน' : exitCode === 0 ? 'สำเร็จ' : `ไม่สำเร็จ (${exitCode})`;
  const summary = element('summary', {}, element('code', { textContent: command }), element('span', { textContent: state }));
  return element('details', {}, summary, element('pre', { textContent: output || 'ไม่มีผลลัพธ์' }));
}

/** Paths are shown as seen from the folder the chat works in. */
const shorten = (path) => (path.startsWith(`${current.chat.workspace}/`) ? path.slice(current.chat.workspace.length + 1) : path);
const canPreview = (path) => /\.(md|png|jpe?g|gif|webp)$/i.test(path) || (native && /\.html?$/i.test(path));

function textNodes(text) {
  const nodes = renderText(text, document);
  for (const pre of nodes.flatMap((node) => [...(node.matches('pre') ? [node] : []), ...node.querySelectorAll('pre')])) {
    const code = pre.textContent;
    const box = element('div', { className: 'code' });
    pre.replaceWith(box);
    box.append(element('header', {}, element('span', { textContent: pre.title || 'โค้ด' }), copyButton(() => code)), pre);
    pre.tabIndex = 0;
    if (nodes.includes(pre)) nodes[nodes.indexOf(pre)] = box;
  }
  for (const table of nodes.flatMap((node) => [...(node.matches('table') ? [node] : []), ...node.querySelectorAll('table')])) {
    const box = element('div', { className: 'table', tabIndex: 0 });
    table.replaceWith(box);
    box.append(table);
    if (nodes.includes(table)) nodes[nodes.indexOf(table)] = box;
  }
  return nodes;
}

async function loadChanges(run) {
  if (!changes.has(run.id)) changes.set(run.id, await api('GET', `runs/${run.id}/changes`));
  return changes.get(run.id);
}

function fileNodes(run, events) {
  const counts = events.findLast((event) => event.type === 'files')?.payload;
  if (!counts || !(counts.added + counts.changed + counts.deleted)) return [];
  const list = element('ul');
  const cards = element('div', { className: 'cards' });
  const open = (path) => guard(() => openFile(path));
  const fill = ({ added, changed, deleted }) => {
    const follow = cards.isConnected && atEnd();
    list.replaceChildren(...[['เพิ่ม', added], ['แก้', changed], ['ลบ', deleted]].flatMap(([label, paths]) => paths.map((path) => {
      if (paths === deleted) return element('li', { textContent: `${label} ${path}` });
      const button = element('button', { type: 'button', className: 'quiet', textContent: path });
      button.addEventListener('click', open(path));
      return element('li', {}, `${label} `, button);
    })));
    cards.replaceChildren(...[...added, ...changed].filter(canPreview).slice(0, 4).map((path) => {
      const button = element('button', { type: 'button', className: 'card' }, element('strong', { textContent: path.split('/').at(-1) }), element('span', { textContent: 'กดเพื่อดู' }));
      button.addEventListener('click', open(path));
      return button;
    }));
    if (follow) $('log').scrollTop = $('log').scrollHeight;
  };
  if (changes.has(run.id)) fill(changes.get(run.id));
  else if (run === current.runs.at(-1) && !active(run)) loadChanges(run).then(fill, () => {});
  const details = element('details', {},
    element('summary', { textContent: `ไฟล์ที่เปลี่ยน: เพิ่ม ${counts.added} แก้ ${counts.changed} ลบ ${counts.deleted}` }), list);
  details.addEventListener('toggle', guard(async () => { if (details.open && !changes.has(run.id)) fill(await loadChanges(run)); }));
  const button = (label, undo, question) => {
    const node = element('button', { type: 'button', textContent: label });
    node.addEventListener('click', guard(async () => {
      if (!confirm(question)) return;
      node.disabled = true;
      try {
        await api('POST', `runs/${run.id}/restore`, { undo });
        $('live').textContent = 'ย้อนไฟล์แล้ว';
      } finally {
        await openChat(current.chat.id);
      }
    }));
    return node;
  };
  const last = events.findLast((event) => event.type === 'restore')?.payload;
  return [cards, element('div', { className: 'files' }, details,
    last && !last.undo
      ? button('เลิกย้อน', true, 'นำไฟล์กลับไปเป็นแบบก่อนกดย้อน? สิ่งที่แก้หลังจากนั้นจะถูกแทนที่')
      : button('ย้อนไฟล์', false, 'นำไฟล์ทั้งโฟลเดอร์กลับไปเป็นแบบก่อนงานนี้? สิ่งที่แก้หลังจากนั้นจะถูกย้อนด้วย กดเลิกย้อนได้'))];
}

function workingLabel(run, events) {
  if (run.status === 'queued') {
    const { queuePosition } = events.findLast((event) => event.type === 'status')?.payload ?? {};
    return queuePosition ? `รอคิว มีอีก ${queuePosition} งานใช้โฟลเดอร์นี้ก่อน` : 'กำลังเก็บจุดย้อนกลับ';
  }
  if (current.live) return 'กำลังเขียน';
  const last = events.at(-1);
  if (last?.type === 'command' && last.payload.exitCode === undefined) return 'กำลังรันคำสั่ง';
  if (last?.type === 'tool') return `กำลัง${tools[last.payload.name] ?? 'ทำงาน'}`;
  return 'กำลังคิด';
}

function answerNodes(run, events, messages) {
  const nodes = [];
  const commands = new Map();
  const step = (node) => {
    if (nodes.at(-1)?.className !== 'steps') nodes.push(element('div', { className: 'steps' }));
    nodes.at(-1).append(node);
  };
  for (const { type, payload } of events) {
    if (type === 'text') nodes.push(...textNodes(payload.text));
    if (type === 'notice') nodes.push(element('p', { className: 'notice', textContent: payload.message }));
    if (type === 'tool') step(element('p', {}, `${tools[payload.name] ?? payload.name} `, element('code', { textContent: shorten(payload.target) })));
    if (type === 'command') {
      const node = commandNode(payload);
      if (commands.has(payload.id)) commands.get(payload.id).replaceWith(node);
      else step(node);
      commands.set(payload.id, node);
    }
  }
  // Old command events are cleaned up and restored backups have no events, so the notebook is the fallback.
  if (!events.some((event) => event.type === 'text')) {
    for (const message of messages) if (message.author !== 'user') nodes.push(...textNodes(message.text));
  }
  if (active(run)) {
    nodes.push(element('div', { className: 'live' }, ...textNodes(current.live)));
    nodes.push(element('p', { className: 'working' }, element('i', { className: 'fold' }), element('span', { textContent: workingLabel(run, events) })));
  }
  if (run.status === 'stopped') nodes.push(element('p', { className: 'notice', textContent: 'คุณหยุดงานนี้' }));
  if (run.errorMessage) nodes.push(element('p', { className: 'notice', textContent: run.errorMessage }));
  const latest = run === current.runs.at(-1);
  if (latest && run.kind === 'chat' && ['failed', 'stopped', 'quota_exhausted'].includes(run.status)) {
    nodes.push(element('div', { className: 'retry' }, ...agents.filter(({ available }) => available).map(({ name }) => {
      const again = name === run.agent;
      const button = element('button', { type: 'button', textContent: again ? 'ลองอีกครั้ง' : `ส่งข้อความเดิมให้ ${names[name]}` });
      button.addEventListener('click', guard(async () => {
        const { id } = current.chat;
        button.disabled = true;
        try {
          await api('POST', `runs/${run.id}/retry`, { agent: name, model: again ? run.model ?? '' : '', effort: again ? run.effort ?? '' : '' });
        } finally {
          await openChat(id);
        }
      }));
      return button;
    })));
  }
  nodes.push(...fileNodes(run, events));
  const answer = messages.findLast((message) => message.author !== 'user');
  if (answer && !active(run)) {
    const foot = element('footer', {}, copyButton(() => answer.text, 'คัดลอกคำตอบ'));
    if (latest && run.kind === 'chat') foot.append(reviewButton(run));
    if (run.status === 'succeeded') foot.append(element('span', { className: 'end', textContent: '๛', ariaHidden: 'true' })); // How old Thai books end.
    nodes.push(foot);
  }
  return nodes;
}

function reviewButton(run) {
  const reviewer = agents.find(({ name }) => name !== run.agent);
  const button = element('button', { type: 'button', className: 'quiet', textContent: `ให้ ${names[reviewer.name]} ตรวจ`, disabled: readOnly || !reviewer.available });
  if (!reviewer.available) button.title = `${names[reviewer.name]} ตรวจให้ไม่ได้: ${reviewer.problem.message}`;
  button.addEventListener('click', guard(async () => {
    const { id } = current.chat;
    button.disabled = true;
    try {
      await api('POST', `chats/${id}/review`, { agent: reviewer.name });
    } finally {
      await openChat(id);
    }
  }));
  return button;
}

/* The open chat */

const atEnd = () => $('log').scrollHeight - $('log').scrollTop - $('log').clientHeight < 80;

function runNode(run) {
  const { messages, events, attachments } = current;
  const mine = messages.filter((message) => message.runId === run.id);
  const label = [run.kind === 'review' && 'ตรวจงาน', run.model, efforts[run.effort]].filter(Boolean).join(' · ');
  return element('section', { className: 'turn' },
    ...mine.filter((message) => message.author === 'user').map((message) => element('article', { className: 'user' },
      element('h2', { className: 'unseen', textContent: names.user }),
      element('p', { textContent: message.text }),
      ...attachments.filter((file) => file.runId === run.id).map((file) => element('p', { className: 'notice', textContent: `แนบ ${file.name}` })))),
    element('article', { className: run.agent },
      element('h2', {}, names[run.agent], ...(label ? [element('small', { textContent: label })] : [])),
      ...answerNodes(run, events.filter((event) => event.runId === run.id), mine)));
}

function draw() {
  drawComposer();
  if (!current) return;
  const { chat, runs } = current;
  const log = $('log');
  const follow = atEnd();
  const opened = new Set([...log.querySelectorAll('details')].flatMap((node, i) => (node.open ? [i] : [])));
  $('title').textContent = chat.title;
  $('workspace').textContent = ownFolder(chat.workspace) ? 'โฟลเดอร์ของแชตนี้ ใน ~/Samut' : chat.workspace;
  $('workspace').title = chat.workspace;
  $('star').setAttribute('aria-pressed', chat.starred);
  log.replaceChildren(...runs.map(runNode));
  log.querySelectorAll('details').forEach((node, i) => { node.open = opened.has(i); });
  if (follow) log.scrollTop = log.scrollHeight;
  $('missing').hidden = !chat.workspaceMissing;
  $('reveal').hidden = !native || chat.workspaceMissing;
  $('delete').disabled = readOnly || runs.some(active);
  for (const id of ['rename', 'star', 'choose-folder']) $(id).disabled = readOnly;
  if (readOnly) log.querySelectorAll('.retry button, .files > button').forEach((button) => { button.disabled = true; });
}

let livePaint = 0;
/** Text arrives many times a second, so only its own part is drawn again. */
function drawLive() {
  livePaint ||= requestAnimationFrame(() => {
    livePaint = 0;
    const node = $('log').querySelector('.live');
    if (!node || !current) return;
    const follow = atEnd();
    node.replaceChildren(...textNodes(current.live));
    const run = current.runs.at(-1);
    $('log').querySelector('.working span').textContent = workingLabel(run, current.events.filter((event) => event.runId === run.id));
    if (follow) $('log').scrollTop = $('log').scrollHeight;
  });
}

function drawComposer() {
  const files = current ? current.attachments.filter((file) => !file.runId) : draft.files;
  $('attached').replaceChildren(...files.map((file) => {
    const remove = element('button', { type: 'button', textContent: '×', ariaLabel: `เอา ${file.name} ออก` });
    remove.addEventListener('click', guard(async () => {
      if (current) {
        await api('DELETE', `attachments/${file.id}`);
        current.attachments = current.attachments.filter(({ id }) => id !== file.id);
      } else draft.files = draft.files.filter((other) => other !== file);
      draw();
    }));
    return element('li', {}, file.name, remove);
  }));
  $('pdf-hint').hidden = !files.some((file) => /\.pdf$/i.test(file.name));
  const folder = current ? current.chat.workspace : draft.folder;
  $('folder-name').textContent = !folder ? 'โฟลเดอร์ใหม่' : ownFolder(folder) ? 'โฟลเดอร์ของแชตนี้' : folder.split('/').at(-1);
  $('folder').title = folder || 'Samut จะสร้างโฟลเดอร์ใหม่ใน ~/Samut กดเพื่อเลือกโฟลเดอร์ของคุณ';
  $('network').checked = current ? current.chat.network : draft.network;
  for (const id of ['network', 'attach', 'folder']) $(id).disabled = readOnly;
  const working = Boolean(current?.runs.some(active));
  $('stop').hidden = !working;
  $('stop').disabled = false;
  $('send').hidden = working;
  $('send').disabled = sending || readOnly || Boolean(current?.chat.workspaceMissing) || !$('text').value.trim();
}

function drawPickers() {
  const available = agents.filter((item) => item.available);
  if (!available.some(({ name }) => name === agent) && available.length) agent = available[0].name;
  $('agents').replaceChildren($('agents').querySelector('legend'), ...agents.map(({ name, available: ready, problem }) => {
    const input = element('input', { type: 'radio', name: 'agent', value: name, className: 'unseen', checked: name === agent, disabled: !ready });
    input.addEventListener('change', () => { agent = name; drawPickers(); });
    return element('label', { className: name, title: problem?.message ?? '' }, input, names[name]);
  }));
  $('model').replaceChildren(...[['', 'รุ่นเริ่มต้น'], ...models[agent], ['other', 'รุ่นอื่น…']].map(([value, textContent]) => element('option', { value, textContent })));
  $('effort').replaceChildren(...[['', 'คิดตามปกติ'], ...Object.entries(efforts).filter(([value]) => value !== 'max' || agent === 'claude')]
    .map(([value, textContent]) => element('option', { value, textContent })));
  $('model-name').hidden = true;
  $('model-name').value = '';
}
$('model').addEventListener('change', () => {
  $('model-name').hidden = $('model').value !== 'other';
  if ($('model').value === 'other') $('model-name').focus();
});

/** A folder that Samut made is named by an ID, which says nothing. */
const ownFolder = (path) => /\/[0-9a-f-]{36}$/.test(path);

function showPage(page) {
  $('home').hidden = page !== 'home';
  for (const id of ['log', 'heading', 'chat-actions']) $(id).hidden = page === 'home';
  $('desk').dataset.page = page;
}

/* The book on the first page. The page works without it. */
let book = null;
let leaving = null;
function openBook() {
  book ??= createBook($('book'), (id) => guard(openChat)(id));
  if (!book) return;
  $('home').classList.add('drawn');
  setTheme();
  guardQuietly(() => book.show(chats.slice(0, 6).map(({ id, title, updatedAt }) => ({ id, title, updatedAt }))))();
}
/** Folds the book before the chat takes its place. */
const closeBook = () => leaving ??= (async () => {
  if (!current && book) {
    $('home').classList.add('leaving');
    await book.hide();
    $('home').classList.remove('leaving');
  }
  leaving = null;
})();

async function goHome() {
  loading++;
  stream?.close();
  current = null;
  lastEvent = 0;
  history.replaceState(null, '', '/');
  closePanel();
  $('missing').hidden = true;
  showPage('home');
  draw();
  $('text').focus();
  await loadChats();
  openBook();
  await listenFromNow();
}
/** The first page listens too, so that the list shows what is working. */
async function listenFromNow() { if (!current) listen(null); }

async function openChat(id) {
  const request = ++loading;
  const data = await api('GET', `chats/${id}`);
  if (request !== loading) return; // Another chat was opened meanwhile.
  const changed = current?.chat.id !== id;
  if (!current) await closeBook();
  if (request !== loading) return;
  const grown = !changed && data.runs.length > current.runs.length;
  current = data;
  if (location.hash !== `#${id}`) history.replaceState(null, '', `#${id}`);
  showPage('chat');
  if (changed) {
    closePanel();
    $('log').replaceChildren();
  }
  draw();
  if (changed || grown) {
    $('log').scrollTop = $('log').scrollHeight;
    for (const turn of [...$('log').children].slice(changed ? -4 : -1)) turn.classList.add('unfold');
  }
  if (innerWidth <= 860) document.body.classList.remove('nav-open');
  listen(data.latestEventId);
  await loadChats();
}

function listen(after) {
  stream?.close();
  if (document.hidden) return;
  stream = new EventSource(after === null ? '/api/events' : `/api/events?after=${after}`);
  stream.onmessage = guard(async ({ data }) => {
    const event = JSON.parse(data);
    if (event.chatId !== current?.chat.id) {
      if (event.type === 'status') await loadChats();
      return;
    }
    if (event.type === 'delta') {
      const { at, text } = event.payload;
      if (at > current.live.length) return; // A part was missed. The whole text follows.
      current.live = current.live.slice(0, at) + text;
      return drawLive();
    }
    if (event.type === 'status') {
      const { status } = event.payload;
      $('live').textContent = { queued: 'งานรอคิว', running: 'AI เริ่มทำงาน' }[status] ?? 'AI หยุดทำงานแล้ว';
      if (!['queued', 'running'].includes(status)) {
        guard(showQuota)();
        if (!$('panel').hidden) guardQuietly(refreshPanel)();
      }
      return openChat(event.chatId);
    }
    if (current.events.some((known) => known.id === event.id)) return;
    if (event.type === 'text') current.live = '';
    current.events.push(event);
    draw();
  });
  // The browser reconnects by itself, except when the server refuses the session.
  stream.onerror = guard(async () => { if (stream.readyState === EventSource.CLOSED) await loadChats(); });
}

/* The files of the chat */

const encode = (path) => encodeURIComponent(path);
let shown = { folder: '', file: null, code: false };

function closePanel() {
  $('panel').hidden = true;
  $('toggle-files').setAttribute('aria-expanded', 'false');
  shown = { folder: '', file: null, code: false };
}
function showPanel(title) {
  $('panel').hidden = false;
  $('toggle-files').setAttribute('aria-expanded', 'true');
  $('panel-title').textContent = title;
  $('panel-title').title = title;
  $('panel-back').hidden = !shown.folder && shown.file === null;
  $('panel-reveal').hidden = !native;
  $('panel-code').hidden = shown.file === null || !/\.(md|html?)$/i.test(shown.file) || !canPreview(shown.file);
  $('panel-code').setAttribute('aria-pressed', shown.code);
}

async function openFolder(folder) {
  const { id, workspace } = current.chat;
  const { entries, more } = await api('GET', `chats/${id}/files?path=${encode(folder)}`);
  if (current?.chat.id !== id) return;
  shown = { folder, file: null, code: false };
  showPanel(folder.split('/').at(-1) || (ownFolder(workspace) ? 'ไฟล์ของแชตนี้' : workspace.split('/').at(-1)));
  $('panel-body').replaceChildren(element('ul', { className: 'entries' }, ...entries.map((entry) => {
    const path = folder ? `${folder}/${entry.name}` : entry.name;
    const size = entry.size === null ? '' : entry.size < 1024 ? `${entry.size} B` : entry.size < 1_048_576 ? `${Math.round(entry.size / 1024)} KB` : `${(entry.size / 1_048_576).toFixed(1)} MB`;
    const button = element('button', { type: 'button', className: entry.folder ? 'folder' : '' }, element('span', { textContent: entry.name }), element('small', { textContent: size }));
    button.addEventListener('click', guard(() => (entry.folder ? openFolder(path) : openFile(path))));
    return element('li', {}, button);
  })));
  if (!entries.length) $('panel-body').append(element('p', { className: 'notice', textContent: 'ยังไม่มีไฟล์ในโฟลเดอร์นี้' }));
  if (more) $('panel-body').append(element('p', { className: 'notice', textContent: `มีอีก ${more} รายการ เปิดดูใน Finder` }));
}

async function openFile(path, code = false) {
  const { id } = current.chat;
  const url = `chats/${id}/file?path=${encode(path)}`;
  let nodes;
  if (/\.(png|jpe?g|gif|webp)$/i.test(path)) nodes = [element('img', { src: `/api/${url}`, alt: path })];
  else if (!code && native && /\.html?$/i.test(path)) {
    const frame = element('iframe', { title: `ตัวอย่าง ${path}` });
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.src = `/api/chats/${id}/preview?path=${encode(path)}`;
    nodes = [frame];
  } else {
    const { text } = await api('GET', url);
    if (text === null) nodes = [element('p', { className: 'notice', textContent: 'แสดงไฟล์ชนิดนี้ที่นี่ไม่ได้ เปิดจาก Finder แทน' })];
    else if (!code && /\.md$/i.test(path)) nodes = [element('div', { className: 'paper' }, ...textNodes(text))];
    else nodes = [element('div', { className: 'code' }, element('header', {}, element('span', { textContent: `${text.split('\n').length} บรรทัด` }), copyButton(() => text)), element('pre', { textContent: text, tabIndex: 0 }))];
  }
  if (current?.chat.id !== id) return;
  shown = { folder: path.split('/').slice(0, -1).join('/'), file: path, code };
  showPanel(path.split('/').at(-1));
  $('panel-body').replaceChildren(...nodes);
  $('panel-body').scrollTop = 0;
}

const refreshPanel = async () => (shown.file === null ? openFolder(shown.folder) : openFile(shown.file, shown.code));
$('toggle-files').addEventListener('click', guard(async () => {
  if (!current) return;
  if ($('panel').hidden) await openFolder('');
  else closePanel();
}));
$('panel-close').addEventListener('click', closePanel);
$('panel-back').addEventListener('click', guard(() => openFolder(shown.file === null ? shown.folder.split('/').slice(0, -1).join('/') : shown.folder)));
$('panel-code').addEventListener('click', guard(() => openFile(shown.file, !shown.code)));
$('panel-reveal').addEventListener('click', guard(() => native.postMessage({ do: 'reveal', path: [current.chat.workspace, shown.file ?? shown.folder].filter(Boolean).join('/') })));

/* Folders and names */

let saveDialog = null;
function ask(heading, field, value, save) {
  saveDialog = save;
  $('dialog-title').textContent = heading;
  $('title-field').hidden = field !== 'title';
  $('workspace-field').hidden = field !== 'workspace';
  const input = $(`chat-${field}`);
  input.value = value;
  $('dialog-problem').textContent = '';
  $('chat-dialog').showModal();
  input.select();
}
$('dialog-cancel').addEventListener('click', () => $('chat-dialog').close());
$('chat-dialog').addEventListener('submit', async (event) => {
  event.preventDefault();
  const submit = $('chat-dialog').querySelector('[type=submit]');
  submit.disabled = true;
  try {
    // Finder and Terminal often add quotes around a copied path.
    await saveDialog($('title-field').hidden ? $('chat-workspace').value.trim().replace(/^(['"])(.*)\1$/, '$2') : $('chat-title').value);
    $('chat-dialog').close();
  } catch (error) {
    $('dialog-problem').textContent = error.message;
  } finally {
    submit.disabled = false;
  }
});

async function setFolder(path) {
  if (current) {
    const { id } = current.chat;
    await api('PATCH', `chats/${id}`, { workspace: path });
    await openChat(id);
  } else {
    draft.folder = path;
    draw();
  }
}
async function chooseFolder() {
  if (!native) return ask('เลือกโฟลเดอร์งาน', 'workspace', current ? '' : draft.folder, setFolder);
  const path = await native.postMessage({ do: 'pickFolder' });
  if (path) await setFolder(path);
}
for (const button of document.querySelectorAll('[data-pick]')) {
  button.hidden = !native;
  button.addEventListener('click', async () => {
    const path = await native.postMessage({ do: 'pickFolder' });
    if (path) $(button.dataset.pick).value = path;
  });
}
$('choose-folder').addEventListener('click', guard(chooseFolder));
$('folder').addEventListener('click', guard(async () => {
  // A chat keeps its folder once work has begun, so the button shows the files instead.
  if (current?.runs.length) return openFolder('');
  await chooseFolder();
}));
$('reveal').addEventListener('click', guard(() => native.postMessage({ do: 'reveal', path: current.chat.workspace })));
/** Samut.app sends these: "open folder" or a folder dropped on its Dock icon, and a click on a notification. */
window.addEventListener('samut-folder', guard(async ({ detail }) => {
  if (readOnly || document.querySelector('dialog[open]')) return;
  if (current) await goHome();
  await setFolder(detail);
  $('text').focus();
}));
window.addEventListener('samut-chat', guard(({ detail }) => openChat(detail)));

$('new-chat').addEventListener('click', guard(goHome));
$('rename').addEventListener('click', () => {
  const { id, title } = current.chat;
  ask('เปลี่ยนชื่อแชต', 'title', title, async (value) => {
    await api('PATCH', `chats/${id}`, { title: value });
    await openChat(id);
  });
});
$('star').addEventListener('click', guard(async () => {
  const { id, starred } = current.chat;
  await api('PATCH', `chats/${id}`, { starred: !starred });
  await openChat(id);
}));
$('network').addEventListener('change', guard(async () => {
  if (!current) {
    draft.network = $('network').checked;
    return;
  }
  const { id } = current.chat;
  try {
    await api('PATCH', `chats/${id}`, { network: $('network').checked });
  } finally {
    await openChat(id); // Always show what is really saved.
  }
}));
$('delete').addEventListener('click', guard(async () => {
  if (!confirm(`ลบแชต “${current.chat.title}” และประวัติทั้งหมด? ไฟล์ในโฟลเดอร์งานจะยังอยู่`)) return;
  await api('DELETE', `chats/${current.chat.id}`);
  await goHome();
}));
$('menu').addEventListener('click', (event) => { if (event.target.closest('button')) $('menu').open = false; });
document.addEventListener('pointerdown', (event) => { if (!$('menu').contains(event.target)) $('menu').open = false; });

/* Writing */

function fit() {
  $('text').style.height = 'auto';
  $('text').style.height = `${$('text').scrollHeight}px`;
}
$('text').addEventListener('input', () => {
  fit();
  drawComposer();
  if (!current) book?.nudge();
});

/** The first line of the message, cut where a character ends. */
function titleFrom(text) {
  const line = text.trim().split('\n')[0].replace(/^[#>*\-\s]+/, '').trim() || 'แชตใหม่';
  const letters = [...new Intl.Segmenter('th').segment(line)].map(({ segment }) => segment);
  return letters.length > 60 ? `${letters.slice(0, 60).join('').slice(0, 199).trimEnd()}…` : line.slice(0, 200);
}

const upload = (id, file) => api('POST', `chats/${id}/attachments`, file, { 'X-File-Name': encodeURIComponent(file.name) });
function checkFiles(files, already) {
  if (already + files.length > 10) throw new Error('แนบได้ไม่เกิน 10 ไฟล์ต่อข้อความ');
  const large = files.find((file) => file.size > 25 * 1024 * 1024);
  if (large) throw new Error(`${large.name} ใหญ่เกิน 25 MB`);
}

$('composer').addEventListener('submit', guard(async (event) => {
  event.preventDefault();
  const text = $('text').value;
  if (!text.trim() || sending || $('send').disabled) return;
  if (!agents.some((item) => item.name === agent && item.available)) throw new Error('ยังไม่มี AI ที่พร้อมใช้ ดูวิธีแก้ที่มุมซ้ายล่าง');
  const choice = { agent, model: $('model').value === 'other' ? $('model-name').value.trim() : $('model').value, effort: $('effort').value };
  sending = true;
  drawComposer();
  let id = current?.chat.id;
  const from = id ?? null;
  try {
    let attachmentIds;
    if (id) attachmentIds = current.attachments.filter((file) => !file.runId).map((file) => file.id);
    else {
      const { chat } = await api('POST', 'chats', { title: titleFrom(text), workspace: draft.folder });
      id = chat.id;
      const { files, network } = draft;
      draft = { folder: '', network: false, files: [] };
      if (network) await api('PATCH', `chats/${id}`, { network });
      attachmentIds = [];
      for (const file of files) attachmentIds.push((await upload(id, file)).attachment.id);
    }
    await api('POST', `chats/${id}/messages`, { ...choice, text, attachmentIds });
    if ($('text').value === text) $('text').value = '';
    fit();
  } finally {
    sending = false;
    if (id && (current?.chat.id ?? null) === from) await openChat(id);
    else drawComposer();
  }
}));

async function attach(files) {
  if (readOnly) return;
  if (!current) {
    checkFiles(files, draft.files.length);
    draft.files.push(...files);
    return drawComposer();
  }
  const { id } = current.chat;
  checkFiles(files, current.attachments.filter((file) => !file.runId).length);
  $('send').disabled = true;
  try {
    for (const file of files) await upload(id, file);
  } finally {
    if (current?.chat.id === id) await openChat(id);
  }
}
$('attach').addEventListener('click', () => $('files').click());
$('files').addEventListener('change', guard(async () => {
  const files = [...$('files').files];
  $('files').value = ''; // So the same file can be chosen again.
  await attach(files);
}));
$('text').addEventListener('paste', guard(async (event) => {
  const files = [...event.clipboardData.files];
  if (!files.length || event.clipboardData.types.includes('text/plain')) return; // Office apps add a picture to copied text.
  event.preventDefault();
  await attach(files);
}));
const dragsFiles = (event) => event.dataTransfer.types.includes('Files');
document.addEventListener('dragover', (event) => {
  if (!dragsFiles(event)) return;
  event.preventDefault(); // Or the browser opens the file instead of the page.
  document.body.classList.add('dropping');
});
document.addEventListener('dragleave', (event) => { if (!event.relatedTarget) document.body.classList.remove('dropping'); });
document.addEventListener('drop', guard(async (event) => {
  if (!dragsFiles(event)) return;
  event.preventDefault();
  document.body.classList.remove('dropping');
  if ([...event.dataTransfer.items].some((item) => item.webkitGetAsEntry()?.isDirectory)) {
    throw new Error(native ? 'ลากโฟลเดอร์ไปวางที่ไอคอน Samut ใน Dock เพื่อเริ่มแชตในโฟลเดอร์นั้น' : 'แนบทั้งโฟลเดอร์ไม่ได้ กดปุ่มโฟลเดอร์ใต้กล่องข้อความแทน');
  }
  await attach([...event.dataTransfer.files]);
}));
$('text').addEventListener('keydown', (event) => {
  // Enter also ends a word in some input methods. 229 is how WebKit says so.
  if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  if (!$('send').hidden) $('composer').requestSubmit();
});
$('stop').addEventListener('click', guard(async () => {
  const run = current.runs.findLast(active);
  if (!run) return;
  $('stop').disabled = true;
  await api('POST', `runs/${run.id}/stop`);
}));
document.addEventListener('visibilitychange', guard(async () => {
  if (document.hidden) stream?.close();
  else if (current) await openChat(current.chat.id);
  else {
    await loadChats();
    await listenFromNow();
  }
}));

/* Search and the side bar */

$('open-search').addEventListener('click', () => {
  document.body.classList.remove('nav-closed');
  if (innerWidth <= 860) document.body.classList.add('nav-open');
  $('search').hidden = false;
  $('open-search').hidden = true;
  $('search').focus();
});
const closeSearch = guard(async () => {
  $('search').value = '';
  $('search').hidden = true;
  $('open-search').hidden = false;
  await loadChats();
});
let typing;
$('search').addEventListener('input', () => {
  clearTimeout(typing);
  typing = setTimeout(guard(loadChats), 150);
});
$('search').addEventListener('keydown', (event) => { if (event.key === 'Escape') closeSearch(); });
$('search').addEventListener('blur', () => { if (!$('search').value) closeSearch(); });
const toggleNav = () => document.body.classList.toggle(innerWidth <= 860 ? 'nav-open' : 'nav-closed');
$('toggle-nav').addEventListener('click', toggleNav);
$('show-nav').addEventListener('click', toggleNav);
/** Samut.app has these in its menu. */
document.addEventListener('keydown', (event) => {
  if (native || !event.metaKey || event.shiftKey || document.querySelector('dialog[open]')) return;
  const button = { k: 'open-search', j: 'toggle-files', '\\': 'toggle-nav' }[event.key];
  if (!button) return;
  event.preventDefault();
  $(button).click();
});

/* Quota, devices and settings */

const span = (minutes) => (minutes % 1440 ? `${Math.round(minutes / 60)} ชม.` : `${minutes / 1440} วัน`);
async function showQuota() {
  const quota = await api('GET', 'quota');
  $('quota').replaceChildren(...agents.filter((item) => item.available).map(({ name }) => {
    const windows = quota[name]?.windows ?? [];
    return element('section', { className: name }, element('h2', { textContent: names[name] }),
      ...windows.map(({ minutes, usedPercent, resetsAt }) => {
        const percent = Math.round(usedPercent);
        const meter = element('meter', { min: 0, max: 100, value: percent, ariaLabel: `ใช้ไป ${percent}%` });
        return element('p', { title: resetsAt ? `เริ่มรอบใหม่ ${when(resetsAt)}` : '' }, element('span', { textContent: span(minutes) }), meter, element('span', { textContent: `${percent}%` }));
      }),
      ...(windows.length ? [] : [element('p', { textContent: name === 'claude' ? 'โควตาจะแสดงหลังจาก Claude ตอบ' : 'ไม่ทราบโควตา' })]));
  }));
}

const when = (time) => new Date(time).toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short' });
let shownLease = '';
function showLease(lease) {
  if (JSON.stringify(lease) === shownLease) return; // Keep focus on a button while nothing changes.
  shownLease = JSON.stringify(lease);
  readOnly = lease.state === 'locked' || lease.state === 'choose';
  const action = (label, path, body, question) => {
    const button = element('button', { type: 'button', textContent: label });
    button.addEventListener('click', guard(async () => {
      if (question && !confirm(question)) return;
      button.disabled = true;
      try {
        await api('POST', path, body);
        location.reload();
      } finally {
        button.disabled = false;
      }
    }));
    return button;
  };
  let text = '';
  let actions = [];
  if (lease.state === 'locked' && lease.released) {
    text = `${lease.deviceName} ใช้งานล่าสุดเมื่อ ${when(lease.lastSeen)} และปิดแล้ว`;
    actions = [action('ใช้ที่เครื่องนี้', 'lease/takeover', {})];
  } else if (lease.state === 'locked') {
    text = `${lease.deviceName} กำลังใช้งานอยู่ เห็นล่าสุดเมื่อ ${when(lease.lastSeen)} ตอนนี้เครื่องนี้อ่านได้อย่างเดียว`;
    actions = [action('ย้ายมาใช้ที่เครื่องนี้', 'lease/takeover', {}, `${lease.deviceName} อาจยังส่งงานล่าสุดมาไม่ถึง ถ้าย้ายตอนนี้ งานส่วนนั้นอาจไม่อยู่ในเครื่องนี้ ย้ายเลยไหม?`)];
  } else if (lease.state === 'choose') {
    const { type, deviceName, createdAt, backupId } = lease.choice;
    text = {
      restore: `มีแชตที่ใหม่กว่าจาก ${deviceName} เมื่อ ${when(createdAt)}`,
      conflict: `เครื่องนี้และ ${deviceName} ต่างมีแชตใหม่ที่อีกเครื่องไม่มี เลือกชุดที่จะใช้ต่อ อีกชุดจะเก็บไว้เป็นไฟล์`,
      unreadable: `ไฟล์สำรองล่าสุดเมื่อ ${when(createdAt)} เปิดไม่ได้ อาจยังดาวน์โหลดไม่เสร็จ รอแล้วลองใหม่ หรือใช้ข้อมูลเครื่องนี้ต่อ`,
    }[type];
    actions = [
      action(type === 'unreadable' ? 'ลองอีกครั้ง' : `ใช้ชุดจาก ${deviceName}`, 'backups/restore', { backupId }),
      action('ใช้ข้อมูลเครื่องนี้ต่อ', 'lease/keep', {}),
    ];
  } else if (lease.state === 'offline') text = 'เปิดโฟลเดอร์สำรองไม่ได้ ใช้งานต่อได้ แต่ยังไม่รู้ว่าเครื่องอื่นใช้อยู่หรือไม่';
  $('lease').hidden = !text;
  $('lease-text').textContent = text;
  $('lease-actions').replaceChildren(...actions);
  draw();
}
setInterval(guardQuietly(async () => { if (!document.hidden && !$('app').hidden) showLease((await api('GET', 'status')).lease); }), 15_000);

let theme = 'dark';
const bright = matchMedia('(prefers-color-scheme: light)');
function setTheme(value = theme) {
  theme = value;
  const now = theme === 'auto' ? (bright.matches ? 'light' : 'dark') : theme;
  document.documentElement.dataset.theme = now;
  for (const input of $('theme').querySelectorAll('input')) input.checked = input.value === theme;
  book?.theme(now === 'dark');
}
bright.addEventListener('change', () => setTheme());
$('theme').addEventListener('change', guard(async (event) => setTheme((await api('PATCH', 'settings', { theme: event.target.value })).theme)));

function showSettings(settings) {
  $('backup-folder').value = settings.backupFolder ?? '';
  $('daily').checked = settings.dailyBackup;
  $('backup-now').disabled = !settings.backupFolder;
  $('settings-problem').textContent = settings.problem ?? '';
  $('backups').replaceChildren(...settings.backups.map(({ id, createdAt }) => {
    const button = element('button', { type: 'button', textContent: 'กู้คืน' });
    const time = new Date(createdAt).toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short' });
    button.addEventListener('click', inSettings(async () => {
      if (!confirm(`แทนที่แชตทั้งหมดในเครื่องนี้ด้วยไฟล์สำรองเมื่อ ${time}? Samut จะเก็บข้อมูลปัจจุบันเป็นไฟล์ไว้ก่อน`)) return;
      await api('POST', 'backups/restore', { backupId: id });
      location.reload();
    }));
    return element('li', {}, time, button);
  }));
  if (!settings.backups.length) $('backups').append(element('li', { textContent: 'ยังไม่มีไฟล์สำรอง' }));
}

/** Errors belong inside the dialog, which covers the page. */
const inSettings = (action) => async (event) => {
  event?.preventDefault();
  $('settings-problem').textContent = '';
  try {
    await action();
  } catch (error) {
    $('settings-problem').textContent = error.message;
  }
};
$('open-settings').addEventListener('click', () => {
  $('settings').showModal();
  void inSettings(async () => showSettings(await api('GET', 'settings')))();
});
$('settings-close').addEventListener('click', () => $('settings').close());
$('settings').addEventListener('submit', inSettings(async () => {
  const backupFolder = $('backup-folder').value.trim().replace(/^(['"])(.*)\1$/, '$2');
  showSettings(await api('PUT', 'settings', { backupFolder, dailyBackup: $('daily').checked }));
  showLease((await api('GET', 'status')).lease);
  $('live').textContent = 'บันทึกแล้ว';
}));
$('backup-now').addEventListener('click', inSettings(async () => {
  await api('POST', 'backups');
  showSettings(await api('GET', 'settings'));
  $('live').textContent = 'สำรองแล้ว';
}));

function showAgents(status) {
  agents = status.agents;
  showLease(status.lease);
  drawPickers();
  const blocked = agents.filter((item) => item.problem);
  $('setup').hidden = !blocked.length;
  $('agent-problems').replaceChildren(...blocked.map(({ name, problem }) => element('div', {},
    element('strong', { textContent: names[name] }),
    element('p', { textContent: problem.message }),
    ...(problem.command ? [element('pre', { textContent: problem.command, tabIndex: 0 }), copyButton(() => problem.command, 'คัดลอกคำสั่ง')] : []))));
  return agents.filter((item) => item.available);
}

$('check-again').addEventListener('click', guard(async () => {
  $('check-again').disabled = true;
  try {
    showAgents(await api('POST', 'status'));
    guard(showQuota)();
    $('live').textContent = 'ตรวจแล้ว';
    draw();
  } finally {
    $('check-again').disabled = false;
  }
}));

if (native) {
  document.documentElement.classList.add('native');
  $('workspace-help').textContent = 'เว้นว่างเพื่อให้ Samut สร้างโฟลเดอร์ใหม่ใน ~/Samut';
}
await guard(async () => {
  const status = await api('GET', 'status');
  setTheme(status.theme);
  showPage('home');
  const available = showAgents(status);
  guard(showQuota)();
  $('app').hidden = false;
  await loadChats();
  const wanted = chats.find((chat) => `#${chat.id}` === location.hash);
  await (wanted ? openChat(wanted.id) : goHome());
  if (!available.length) showProblem('ยังไม่มี AI ที่พร้อมใช้ ดูวิธีแก้ที่มุมซ้ายล่าง');
  await native?.postMessage({ do: 'ready' });
})();

addEventListener('error', (e) => { (window.DBG ??= { n: 0 }).e = e.message; });
setInterval(() => { $('hint').textContent = JSON.stringify(window.DBG ?? 'none') + document.hidden + ' ' + $('home').className + getComputedStyle($('book')).cssText.length; }, 300);
setTimeout(() => setInterval(() => window.REDRAW?.(), 300), 11000);
