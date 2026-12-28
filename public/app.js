import { renderText } from './render.js';

const $ = (id) => document.getElementById(id);
const names = { user: 'คุณ', claude: 'Claude', codex: 'Codex' };
let current = null; // The open chat, as sent by GET /api/chats/:id.
let agents = [];
let readOnly = false;
let stream = null;
let loading = 0;
const native = window.webkit?.messageHandlers?.samut; // Only inside Samut.app.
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
    throw new Error('ติดต่อ Samut ไม่ได้ ตรวจว่ายังเปิดอยู่ใน Terminal');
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

async function loadChats() {
  const { chats } = await api('GET', 'chats');
  $('chats').replaceChildren(...chats.map((chat) => {
    const button = element('button', { type: 'button', textContent: chat.title });
    if (chat.id === current?.chat.id) button.setAttribute('aria-current', 'true');
    if (chat.active) button.append(element('small', { textContent: 'กำลังทำงาน' }));
    button.addEventListener('click', guard(() => openChat(chat.id)));
    return element('li', {}, button);
  }));
  return chats;
}

function entry(author, label, nodes) {
  const article = element('article', { className: author }, element('h2', { textContent: names[author] }));
  if (label) article.append(element('p', { className: 'notice', textContent: label }));
  article.append(...nodes);
  return article;
}

function commandNode({ command, exitCode, output }) {
  const state = exitCode === undefined ? 'กำลังรัน' : exitCode === 0 ? 'สำเร็จ' : `ไม่สำเร็จ (${exitCode})`;
  const summary = element('summary', {}, element('code', { textContent: command }), element('span', { textContent: state }));
  return element('details', {}, summary, element('pre', { textContent: output || 'ไม่มีผลลัพธ์' }));
}

function fileNodes(run, events) {
  const counts = events.findLast((event) => event.type === 'files')?.payload;
  if (!counts || !(counts.added + counts.changed + counts.deleted)) return [];
  const list = element('ul');
  const fill = ({ added, changed, deleted }) => list.replaceChildren(
    ...[['เพิ่ม', added], ['แก้', changed], ['ลบ', deleted]].flatMap(([label, paths]) => paths.map((path) => element('li', { textContent: `${label} ${path}` }))));
  if (changes.has(run.id)) fill(changes.get(run.id));
  const details = element('details', {},
    element('summary', { textContent: `ไฟล์ที่เปลี่ยน: เพิ่ม ${counts.added} แก้ ${counts.changed} ลบ ${counts.deleted}` }), list);
  details.addEventListener('toggle', guard(async () => {
    if (!details.open || changes.has(run.id)) return;
    changes.set(run.id, await api('GET', `runs/${run.id}/changes`));
    fill(changes.get(run.id));
  }));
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
  return [element('div', { className: 'files' }, details,
    last && !last.undo
      ? button('เลิกย้อน', true, 'นำไฟล์กลับไปเป็นแบบก่อนกดย้อน? สิ่งที่แก้หลังจากนั้นจะถูกแทนที่')
      : button('ย้อนไฟล์', false, 'นำไฟล์ทั้งโฟลเดอร์กลับไปเป็นแบบก่อนงานนี้? สิ่งที่แก้หลังจากนั้นจะถูกย้อนด้วย กดเลิกย้อนได้'))];
}

function answerNodes(run, events, messages) {
  const nodes = [];
  const commands = new Map();
  for (const { type, payload } of events) {
    if (type === 'text') nodes.push(...renderText(payload.text, document));
    if (type === 'notice') nodes.push(element('p', { className: 'notice', textContent: payload.message }));
    if (type === 'command') {
      const node = commandNode(payload);
      if (commands.has(payload.id)) nodes[commands.get(payload.id)] = node;
      else commands.set(payload.id, nodes.push(node) - 1);
    }
  }
  // Old command events are cleaned up and restored backups have no events, so the notebook is the fallback.
  if (!events.some((event) => event.type === 'text')) {
    for (const message of messages) if (message.author !== 'user') nodes.push(...renderText(message.text, document));
  }
  if (run.status === 'stopped') nodes.push(element('p', { className: 'notice', textContent: 'คุณหยุดงานนี้' }));
  if (run.errorMessage) nodes.push(element('p', { className: 'notice', textContent: run.errorMessage }));
  if (run === current.runs.at(-1) && run.kind === 'chat' && ['failed', 'stopped', 'quota_exhausted'].includes(run.status)) {
    nodes.push(element('div', { className: 'retry' }, ...agents.filter((agent) => agent.available).map(({ name }) => {
      const again = name === run.agent;
      const button = element('button', { type: 'button', textContent: again ? 'ลองอีกครั้ง' : `ส่งข้อความเดิมให้ ${names[name]}` });
      button.addEventListener('click', guard(async () => {
        const { id } = current.chat;
        button.disabled = true;
        try {
          await api('POST', `runs/${run.id}/retry`, { agent: name, model: again ? run.model ?? '' : '' });
        } finally {
          await openChat(id);
        }
      }));
      return button;
    })));
  }
  nodes.push(...fileNodes(run, events));
  if (run.status === 'queued') {
    const { queuePosition } = events.findLast((event) => event.type === 'status')?.payload ?? {};
    nodes.push(element('p', { className: 'notice', textContent: queuePosition ? `รอคิว มีอีก ${queuePosition} งานใช้โฟลเดอร์นี้ก่อน` : 'กำลังเก็บจุดย้อนกลับ' }));
  }
  if (run.status === 'running') nodes.push(element('p', { className: 'notice', textContent: 'กำลังทำงาน' }));
  return nodes;
}

function draw() {
  const { chat, runs, messages, events, attachments } = current;
  const log = $('log');
  const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  const opened = new Set([...log.querySelectorAll('details')].flatMap((node, i) => (node.open ? [i] : [])));
  $('title').textContent = chat.title;
  $('workspace').textContent = chat.workspace;
  $('network').checked = chat.network;
  log.replaceChildren(...runs.flatMap((run) => {
    const mine = messages.filter((message) => message.runId === run.id);
    const asked = mine.filter((message) => message.author === 'user');
    return [
      ...asked.map((message) => entry('user', '', [
        ...renderText(message.text, document),
        ...attachments.filter((file) => file.runId === run.id).map((file) => element('p', { className: 'notice', textContent: `แนบ ${file.name}` })),
      ])),
      entry(run.agent, [run.kind === 'review' && 'ตรวจงาน', run.model && `รุ่น ${run.model}`].filter(Boolean).join(' '), answerNodes(run, events.filter((event) => event.runId === run.id), mine)),
    ];
  }));
  log.querySelectorAll('details').forEach((node, i) => { node.open = opened.has(i); });
  if (atEnd) log.scrollTop = log.scrollHeight;

  $('attached').replaceChildren(...attachments.filter((file) => !file.runId).map((file) => {
    const remove = element('button', { type: 'button', textContent: 'เอาออก', ariaLabel: `เอา ${file.name} ออก` });
    remove.addEventListener('click', guard(async () => {
      await api('DELETE', `attachments/${file.id}`);
      current.attachments = current.attachments.filter(({ id }) => id !== file.id);
      draw();
    }));
    return element('li', {}, file.name, remove);
  }));
  $('pdf-hint').hidden = !attachments.some((file) => !file.runId && /\.pdf$/i.test(file.name));

  $('missing').hidden = !chat.workspaceMissing;
  $('reveal').hidden = !native || chat.workspaceMissing;

  const busy = readOnly || runs.some((run) => run.status === 'running' || run.status === 'queued');
  $('stop').hidden = !runs.some((run) => run.status === 'running' || run.status === 'queued');
  $('stop').disabled = false;
  $('send').disabled = busy || chat.workspaceMissing || !$('agent').options.length;
  $('delete').disabled = busy;
  for (const id of ['rename', 'network', 'attach', 'choose-folder']) $(id).disabled = readOnly;
  if (readOnly) $('log').querySelectorAll('.retry button, .files button').forEach((button) => { button.disabled = true; });

  const answer = messages.findLast((message) => message.author !== 'user' && message.kind === 'chat');
  const reviewer = agents.find(({ name }) => name === (answer?.author === 'codex' ? 'claude' : 'codex'));
  $('review').textContent = `ให้ ${names[reviewer.name]} ตรวจ`;
  $('review').hidden = !answer;
  $('review').disabled = busy || !reviewer.available;
  $('review').value = reviewer.name;
  $('review-problem').textContent = answer && !reviewer.available ? `${names[reviewer.name]} ตรวจให้ไม่ได้: ${reviewer.problem.message}` : '';
}

async function openChat(id) {
  const request = ++loading;
  const data = await api('GET', `chats/${id}`);
  if (request !== loading) return; // Another chat was opened meanwhile.
  const changed = current?.chat.id !== id;
  current = data;
  if (location.hash !== `#${id}`) history.replaceState(null, '', `#${id}`);
  $('empty').hidden = true;
  $('chat').hidden = false;
  if (changed) $('log').replaceChildren();
  draw();
  if (changed) $('log').scrollTop = $('log').scrollHeight;
  listen(data.latestEventId);
  await loadChats();
}

function listen(after) {
  stream?.close();
  if (document.hidden) return;
  stream = new EventSource(`/api/events?after=${after}`);
  stream.onmessage = guard(async ({ data }) => {
    const event = JSON.parse(data);
    if (event.chatId !== current?.chat.id) {
      if (event.type === 'status') await loadChats();
      return;
    }
    if (event.type === 'status') {
      $('live').textContent = { queued: 'งานรอคิว', running: 'AI เริ่มทำงาน' }[event.payload.status] ?? 'AI หยุดทำงานแล้ว';
      if (!['queued', 'running'].includes(event.payload.status)) guard(showQuota)();
      return openChat(event.chatId);
    }
    if (current.events.some((known) => known.id === event.id)) return;
    current.events.push(event);
    draw();
  });
  // The browser reconnects by itself, except when the server refuses the session.
  stream.onerror = guard(async () => { if (stream.readyState === EventSource.CLOSED) await loadChats(); });
}

function askChat(heading, save, chat, folderOnly = false) {
  $('dialog-title').textContent = heading;
  $('dialog-save').textContent = save;
  $('chat-title').value = chat?.title ?? 'แชตใหม่';
  $('chat-workspace').value = '';
  $('workspace-field').hidden = Boolean(chat) && !folderOnly;
  $('dialog-problem').textContent = '';
  $('chat-dialog').showModal();
  $('chat-title').select();
}

let editing = null;
$('new-chat').addEventListener('click', () => { editing = null; askChat('แชตใหม่', 'สร้างแชต'); });
$('choose-folder').addEventListener('click', () => { editing = current.chat; askChat('เลือกโฟลเดอร์งาน', 'บันทึก', editing, true); });
$('rename').addEventListener('click', () => { editing = current.chat; askChat('เปลี่ยนชื่อแชต', 'บันทึก', editing); });
$('dialog-cancel').addEventListener('click', () => $('chat-dialog').close());
$('chat-dialog').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('dialog-save').disabled = true;
  try {
    const title = $('chat-title').value;
    // Finder and Terminal often add quotes around a copied path.
    const workspace = $('chat-workspace').value.trim().replace(/^(['"])(.*)\1$/, '$2');
    const { chat } = editing
      ? await api('PATCH', `chats/${editing.id}`, $('workspace-field').hidden ? { title } : { title, workspace })
      : await api('POST', 'chats', { title, workspace });
    $('chat-dialog').close();
    await openChat(chat.id);
    if (!editing) $('text').focus();
  } catch (error) {
    $('dialog-problem').textContent = error.message;
  } finally {
    $('dialog-save').disabled = false;
  }
});

function useFolder(path) {
  $('chat-workspace').value = path;
  if (!editing && $('chat-title').value === 'แชตใหม่') $('chat-title').value = path.split('/').at(-1).slice(0, 200);
}
for (const button of document.querySelectorAll('[data-pick]')) {
  button.hidden = !native;
  button.addEventListener('click', async () => {
    const path = await native.postMessage({ do: 'pickFolder' });
    if (!path) return;
    if (button.dataset.pick === 'chat-workspace') useFolder(path);
    else $(button.dataset.pick).value = path;
  });
}
if (native) $('workspace-help').textContent = 'เว้นว่างเพื่อให้ Samut สร้างโฟลเดอร์ใหม่ใน ~/Samut';
$('reveal').addEventListener('click', guard(() => native.postMessage({ do: 'reveal', path: current.chat.workspace })));
/** Samut.app sends this for "open folder" and for a folder dropped on its Dock icon. */
window.addEventListener('samut-folder', ({ detail }) => {
  if (readOnly || document.querySelector('dialog[open]')) return;
  $('new-chat').click();
  useFolder(detail);
});

$('network').addEventListener('change', guard(async () => {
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
  stream?.close();
  current = null;
  history.replaceState(null, '', '/');
  $('chat').hidden = true;
  $('empty').hidden = false;
  await loadChats();
}));

$('composer').addEventListener('submit', guard(async (event) => {
  event.preventDefault();
  const { id } = current.chat;
  const text = $('text').value;
  $('send').disabled = true;
  try {
    await api('POST', `chats/${id}/messages`, {
      agent: $('agent').value, model: $('model').value.trim(), text, attachmentIds: current.attachments.filter((file) => !file.runId).map((file) => file.id),
    });
    $('text').value = '';
  } catch (error) {
    draw();
    throw error;
  }
  if (current?.chat.id === id) await openChat(id);
}));
$('review').addEventListener('click', guard(async () => {
  const { id } = current.chat;
  $('review').disabled = true;
  try {
    await api('POST', `chats/${id}/review`, { agent: $('review').value });
  } finally {
    await openChat(id);
  }
}));
$('attach').addEventListener('click', () => $('files').click());
async function attach(files) {
  if (!current || readOnly) throw new Error('เปิดแชตก่อนแนบไฟล์');
  const { id } = current.chat;
  if (current.attachments.filter((file) => !file.runId).length + files.length > 10) throw new Error('แนบได้ไม่เกิน 10 ไฟล์ต่อข้อความ');
  const large = files.find((file) => file.size > 25 * 1024 * 1024);
  if (large) throw new Error(`${large.name} ใหญ่เกิน 25 MB`);
  $('send').disabled = true;
  try {
    for (const file of files) await api('POST', `chats/${id}/attachments`, file, { 'X-File-Name': encodeURIComponent(file.name) });
  } finally {
    if (current?.chat.id === id) await openChat(id);
  }
}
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
    throw new Error(native ? 'ลากโฟลเดอร์ไปวางที่ไอคอน Samut ใน Dock เพื่อเปิดเป็นแชตใหม่' : 'แนบทั้งโฟลเดอร์ไม่ได้ เลือกเป็นโฟลเดอร์งานตอนสร้างแชตแทน');
  }
  await attach([...event.dataTransfer.files]);
}));
$('agent').addEventListener('change', () => { $('model').value = ''; }); // Each agent has its own model names.
$('text').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.isComposing && !$('send').disabled) {
    event.preventDefault();
    $('composer').requestSubmit();
  }
});
$('stop').addEventListener('click', guard(async () => {
  const run = current.runs.findLast(({ status }) => status === 'running' || status === 'queued');
  if (!run) return;
  $('stop').disabled = true;
  await api('POST', `runs/${run.id}/stop`);
}));
document.addEventListener('visibilitychange', guard(async () => {
  if (document.hidden) stream?.close();
  else if (current) await openChat(current.chat.id);
}));

const span = (minutes) => (minutes % 1440 ? `${Math.round(minutes / 60)} ชั่วโมง` : `${minutes / 1440} วัน`);
async function showQuota() {
  const quota = await api('GET', 'quota');
  $('quota').replaceChildren(...agents.filter((agent) => agent.available).map(({ name }) => element('li', {
    textContent: quota[name]?.windows.length
      ? `${names[name]} ${quota[name].windows.map(({ minutes, usedPercent, resetsAt }) =>
        `ใช้ไป ${Math.round(usedPercent)}% ของรอบ ${span(minutes)}${resetsAt ? ` เริ่มใหม่ ${new Date(resetsAt).toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short' })}` : ''}`).join(', ')}`
      : name === 'claude' ? 'โควตา Claude จะแสดงหลังจาก Claude ตอบ' : `${names[name]} ไม่ทราบโควตา`,
  })));
}

const when = (time) => new Date(time).toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short' });
let shownLease = '';
function showLease(lease) {
  if (JSON.stringify(lease) === shownLease) return; // Keep focus on a button while nothing changes.
  shownLease = JSON.stringify(lease);
  readOnly = lease.state === 'locked' || lease.state === 'choose';
  $('new-chat').disabled = readOnly;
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
  if (current) draw();
}
setInterval(guardQuietly(async () => { if (!document.hidden && !$('app').hidden) showLease((await api('GET', 'status')).lease); }), 15_000);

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
  const chosen = $('agent').value;
  const available = agents.filter((agent) => agent.available);
  $('agent').replaceChildren(...available.map(({ name }) => element('option', { value: name, textContent: names[name] })));
  if (available.some(({ name }) => name === chosen)) $('agent').value = chosen;
  const blocked = agents.filter((agent) => agent.problem);
  $('setup').hidden = !blocked.length;
  $('agent-problems').replaceChildren(...blocked.map(({ name, problem }) => element('div', {},
    element('strong', { textContent: names[name] }),
    element('p', { textContent: problem.message }),
    ...(problem.command ? [element('pre', { textContent: problem.command, tabIndex: 0 })] : []))));
  return available;
}

$('check-again').addEventListener('click', guard(async () => {
  $('check-again').disabled = true;
  try {
    showAgents(await api('POST', 'status'));
    guard(showQuota)();
    $('live').textContent = 'ตรวจแล้ว';
    if (current) draw();
  } finally {
    $('check-again').disabled = false;
  }
}));

await guard(async () => {
  const available = showAgents(await api('GET', 'status'));
  guard(showQuota)();
  $('app').hidden = false;
  const chats = await loadChats();
  const wanted = chats.find((chat) => `#${chat.id}` === location.hash) ?? chats[0];
  if (wanted) await openChat(wanted.id);
  if (!available.length) showProblem('ยังไม่มี AI ที่พร้อมใช้ ดูวิธีแก้ที่มุมซ้ายล่าง');
  await native?.postMessage({ do: 'ready' });
})();
