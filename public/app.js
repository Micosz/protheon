import { renderText } from './render.js';
import { findText } from './find.js';
import { sumUsage, usageOfRuns } from './usage.js';
import { createWater } from './water.js';
import { createFigures } from './figures.js';
import { fileWord, matching, quotaWarning, quoted } from './composer.js';
import { formatPickedMessage, pickedChipLabel, sanitizePicked } from './picker.js';

const $ = (id) => document.getElementById(id);
const names = { user: 'You', claude: 'Claude', codex: 'Codex', gemini: 'Gemini' };
let models = {}; // What each agent offers. Empty until its CLI has answered.
const chosen = { claude: { model: '', effort: '' }, codex: { model: '', effort: '' }, gemini: { model: '', effort: '' } };
const efforts = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra', max: 'Max' };
const tools = {
  Read: ['Reading', 'Read'], Glob: ['Finding files', 'Found files'], Grep: ['Searching in files', 'Searched files for'],
  WebSearch: ['Searching the web', 'Searched the web for'], WebFetch: ['Reading a web page', 'Read'], ReadWebPage: ['Reading a web page', 'Read'],
  Edit: ['Editing', 'Edited'], Write: ['Writing a file', 'Wrote'], NotebookEdit: ['Editing', 'Edited'],
};
const native = window.webkit?.messageHandlers?.samut; // Only inside Protheon.app.
const active = (run) => run?.status === 'running' || run?.status === 'queued';
const isSide = (run) => run?.kind === 'side'; // A question asked while the main task works. The main task never sees it.
let current = null; // The open chat, as sent by GET /api/chats/:id. Null on the first page.
let draft = { project: null, folder: '', network: false, files: [] }; // For the chat that the first message will create.
let chats = [];
let projects = [];
let agents = [];
let agent = 'claude';
let quotas = {}; // As last read, by agent. Reading takes seconds, so everything that shows it shares this.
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
    throw new Error("Can't reach Protheon. Check that it is still open");
  }
  const data = await response.json();
  if (response.status === 401) {
    stream?.close();
    $('app').hidden = true;
    $('signed-out').hidden = false;
  }
  if (!response.ok) throw Object.assign(new Error(data.error.message), { code: data.error.code });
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
  $('live').textContent = 'Copied';
}

function copyButton(read, label = 'Copy') {
  const button = element('button', { type: 'button', className: 'quiet', textContent: label });
  button.addEventListener('click', guard(async () => {
    await copy(read());
    button.textContent = 'Copied';
    setTimeout(() => { button.textContent = label; }, 1500);
  }));
  return button;
}

/* The list of chats */

const ages = [[0, 'Today'], [1, 'Yesterday'], [7, 'Last 7 days'], [30, 'Last 30 days'], [Infinity, 'Older']];
function groupOf(chat) {
  if (chat.starred) return 'Starred';
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(chat.updatedAt).setHours(0, 0, 0, 0)) / 86_400_000);
  return ages.find(([limit]) => days <= limit)[1];
}

const projectOf = (chat) => projects.find(({ id }) => id === chat.projectId);

function chatNode(chat) {
  const button = element('button', { type: 'button' }, element('span', { textContent: chat.title }));
  if (chat.id === current?.chat.id) button.setAttribute('aria-current', 'true');
  if (chat.active) button.append(workingMark());
  button.addEventListener('click', guard(async () => {
    await openChat(chat.id);
    if (document.body.classList.contains('nav-peek') && !$('search').hidden) await closeSearch();
  }));
  const remove = iconButton('bin', 'Delete chat', `Delete “${chat.title}”`, guard(() => deleteChat(chat)));
  remove.disabled ||= Boolean(chat.active);
  return element('li', {}, button, remove);
}
const workingMark = () => element('i', { className: 'zero', title: 'Working', role: 'img', ariaLabel: 'Working' });
function iconButton(icon, title, ariaLabel, action) {
  const button = element('button', { type: 'button', className: 'icon', title, ariaLabel, disabled: readOnly });
  button.append($(icon).content.cloneNode(true));
  button.addEventListener('click', action);
  return button;
}

/** The open project shows its chats. Clicking the project opens its main coordinator chat. */
async function openProjectCoordinator(project) {
  const { chat } = await api('POST', `projects/${project.id}/coordinator`);
  if (project.agent && agents.some(({ name, available }) => name === project.agent && available)) {
    agent = project.agent;
    drawPickers();
  }
  await openChat(chat.id);
}
function projectsNode() {
  const open = current ? current.chat.projectId : draft.project;
  const add = element('button', { type: 'button', className: 'icon add', title: 'New project', ariaLabel: 'New project', textContent: '+', disabled: readOnly });
  add.addEventListener('click', () => editProject(null));
  return element('section', { className: 'projects' }, element('h2', {}, 'Projects', add), element('ul', {}, ...projects.map((project) => {
    const mine = chats.filter((chat) => chat.projectId === project.id && chat.role !== 'coordinator');
    const isCoord = current?.chat.projectId === project.id && current.chat.role === 'coordinator';
    const button = element('button', { type: 'button', ariaExpanded: String(project.id === open) }, $('case').content.cloneNode(true), element('span', { textContent: project.name }));
    if ((!current && project.id === open) || isCoord) button.setAttribute('aria-current', 'true');
    if (project.id !== open && mine.some((chat) => chat.active)) button.append(workingMark());
    button.addEventListener('click', guard(() => (readOnly ? goHome(project) : openProjectCoordinator(project))));
    const start = element('button', { type: 'button', className: 'icon start', title: 'New chat in this project', ariaLabel: `New chat in “${project.name}”`, textContent: '+', disabled: readOnly });
    start.addEventListener('click', guard(() => goHome(project)));
    return element('li', {}, button, start, iconButton('pencil', 'Edit project', `Edit “${project.name}”`, () => editProject(project)),
      ...(project.id === open && mine.length ? [element('ul', {}, ...mine.map(chatNode))] : []));
  })));
}

let searches = 0;
async function loadChats() {
  const request = ++searches;
  const query = $('search').value.trim();
  const [{ chats: all }, saved, { chats: found } = { chats: all }] = await Promise.all([api('GET', 'chats'), api('GET', 'projects'), query ? api('GET', `chats?q=${encodeURIComponent(query)}`) : undefined]);
  if (request !== searches) return;
  projects = saved.projects;
  chats = all;
  const listed = query ? found : found.filter((chat) => chat.starred || !chat.projectId); // The others are under their project.
  const groups = new Map();
  for (const chat of [...listed.filter((item) => item.starred), ...listed.filter((item) => !item.starred)]) {
    const name = groupOf(chat);
    groups.set(name, [...groups.get(name) ?? [], chatNode(chat)]);
  }
  $('chats').replaceChildren(...(query ? [] : [projectsNode()]), ...[...groups].map(([name, items]) => element('section', {}, element('h2', { textContent: name }), element('ul', {}, ...items))));
  if (!found.length) $('chats').append(element('p', { className: 'notice', textContent: query ? 'No chat has these words' : 'No chats yet' }));
  if (!current) drawWelcome();
  drawWork();
}

/* One answer */

function commandNode({ command, exitCode, output }) {
  const state = exitCode === undefined ? 'Running' : exitCode === 0 ? 'Done' : `Failed (${exitCode})`;
  const summary = element('summary', {}, element('code', { textContent: command }), element('span', { textContent: state }));
  return element('details', {}, summary, element('pre', { textContent: output || 'No output' }));
}

/** Paths are shown as seen from the folder the chat works in. */
const shorten = (path) => (path.startsWith(`${current.chat.workspace}/`) ? path.slice(current.chat.workspace.length + 1) : path);
const canPreview = (path) => /\.(md|png|jpe?g|gif|webp)$/i.test(path) || (native && /\.(html?|pdf|docx|xlsx|pptx)$/i.test(path));

function textNodes(text) {
  const nodes = renderText(text, document);
  for (const pre of nodes.flatMap((node) => [...(node.matches('pre') ? [node] : []), ...node.querySelectorAll('pre')])) {
    const code = pre.textContent;
    const box = element('div', { className: 'code' });
    pre.replaceWith(box);
    box.append(element('header', {}, element('span', { textContent: pre.title || 'Code' }), copyButton(() => code)), pre);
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

const UNDO_RESTORE = 'Bring the files back to how they were before the restore? Later changes will be replaced.';
function fileNodes(run, events) {
  const last = events.findLast((event) => event.type === 'restore')?.payload;
  const isUndo = Boolean(last && !last.undo);
  const counts = events.findLast((event) => event.type === 'files')?.payload ?? run.files ?? { added: 0, changed: 0, deleted: 0 };
  if (!isUndo && !(counts.added + counts.changed + counts.deleted)) return [];
  const list = element('ul');
  const cards = element('div', { className: 'cards' });
  const open = (path) => guard(() => openFile(path));
  const button = (label, undo, question) => {
    const node = element('button', { type: 'button', textContent: label });
    node.addEventListener('click', guard(async () => {
      if (!confirm(question)) return;
      node.disabled = true;
      try {
        await api('POST', `runs/${run.id}/restore`, { undo });
        $('live').textContent = 'Files restored';
      } finally {
        await openChat(current.chat.id);
      }
    }));
    return node;
  };
  const restore = isUndo
    ? button('Undo restore', true, UNDO_RESTORE)
    : button('Restore files', false, 'Bring the whole folder back to how it was before this task? Later changes will be undone too. You can undo the restore.');
  const note = element('span', { className: 'restore-note', hidden: true });
  // Undo uses the newer restore snapshot, so only Restore files depends on restorable.
  const disableRestore = () => {
    if (isUndo) return;
    restore.disabled = true;
    restore.title = 'The restore point is gone';
    note.textContent = 'Restore point is gone';
    note.hidden = false;
  };
  if (run.restorable === false) disableRestore();
  const fill = ({ added, changed, deleted, restorable }) => {
    if (restorable === false) disableRestore();
    const follow = cards.isConnected && follows();
    list.replaceChildren(...[['Added', added], ['Changed', changed], ['Deleted', deleted]].flatMap(([label, paths]) => paths.map((path) => {
      const button = element('button', { type: 'button', className: 'quiet', textContent: path });
      button.addEventListener('click', guard(() => openDiff(run.id, path)));
      return element('li', {}, `${label} `, button);
    })));
    cards.replaceChildren(...[...added, ...changed].filter(canPreview).slice(0, 4).map((path) => {
      const button = element('button', { type: 'button', className: 'card' }, element('strong', { textContent: path.split('/').at(-1) }), element('span', { textContent: 'Open' }));
      button.addEventListener('click', open(path));
      return button;
    }));
    if (follow) $('log').scrollTop = $('log').scrollHeight;
  };
  if (changes.has(run.id)) fill(changes.get(run.id));
  else if (run === latestRun() && !active(run)) loadChanges(run).then(fill, () => {});
  const details = element('details', {},
    element('summary', { textContent: `Files: ${counts.added} added, ${counts.changed} changed, ${counts.deleted} deleted` }), list);
  details.addEventListener('toggle', guard(async () => { if (details.open && !changes.has(run.id)) fill(await loadChanges(run)); }));
  return [cards, element('div', { className: 'files' }, details, ...(run.inCopy ? [] : [restore, note]))]; // A copy is discarded instead.
}

const latestRun = () => current.runs.findLast((run) => !isSide(run));
const mainWork = () => current?.runs.find((run) => active(run) && !isSide(run));

function workingLabel(run, events) {
  if (run.status === 'queued') {
    const { queuePosition } = events.findLast((event) => event.type === 'status')?.payload ?? {};
    return queuePosition ? `In line: ${queuePosition} more ${queuePosition === 1 ? 'task uses' : 'tasks use'} this folder first` : 'Saving a restore point';
  }
  if (current.live && !isSide(run)) return 'Writing';
  const last = events.at(-1);
  if (last?.type === 'command' && last.payload.exitCode === undefined) return 'Running a command';
  if (last?.type === 'tool') return tools[last.payload.name]?.[0] ?? 'Working';
  return 'Thinking';
}

const secondsOf = (run) => (run.startedAt ? String(Math.max(0, Math.floor((Date.now() - run.startedAt) / 1000))).padStart(2, '0') : '');
setInterval(() => {
  for (const count of $('log').querySelectorAll('.working b')) count.textContent = secondsOf(current?.runs.find(({ id }) => id === count.closest('[data-run]').dataset.run) ?? {});
  for (const time of $('work').querySelectorAll('[data-since]')) time.textContent = workedFor(time.dataset.since);
}, 1000);

/** The blocks that the cards below the answer were made from. One that made no card stays, so nothing is lost. */
function withoutBlocks(run, text) {
  if (current.chat.role !== 'coordinator') return text;
  const made = (list) => active(run) || (list ?? []).some((proposal) => proposal.runId === run.id);
  const names = [...(made(current.proposals) ? ['tasks'] : []), ...(made(current.memoryProposals) ? ['memory'] : [])];
  return names.length ? text.replace(new RegExp(`\`\`\`protheon-(?:${names.join('|')})[^\\n]*(?:\\n[\\s\\S]*?(?:\\n\`\`\`|$)|$)`, 'g'), '').trimEnd() : text;
}

const cards = new Map(); // Task cards by proposal ID. The page is drawn often, and must not lose what was typed.
function proposalCard(proposal) {
  const key = JSON.stringify([proposal, readOnly]);
  if (cards.get(proposal.id)?.key === key) return cards.get(proposal.id).node;
  const titleInput = element('input', { type: 'text', value: proposal.title, maxLength: 200, disabled: readOnly || proposal.status !== 'pending', ariaLabel: 'Task title' });
  const promptInput = element('textarea', { value: proposal.prompt, rows: 3, maxLength: 200_000, disabled: readOnly || proposal.status !== 'pending', ariaLabel: 'Task instructions' });
  const agentSelect = element('select', { disabled: readOnly || proposal.status !== 'pending', ariaLabel: 'Agent' },
    ...['claude', 'codex', 'gemini'].map((name) => new Option(names[name], name, false, proposal.agent === name)));
  const controls = element('div', { className: 'proposal-actions' }, agentSelect);
  if (proposal.status === 'pending') {
    const startBtn = element('button', { type: 'button', className: 'primary', textContent: proposal.taskChatId ? 'Send to task' : 'Start task', disabled: readOnly });
    const dismissBtn = element('button', { type: 'button', className: 'quiet', textContent: 'Dismiss', disabled: readOnly });
    startBtn.addEventListener('click', guard(async () => {
      startBtn.disabled = true;
      try {
        await api('POST', `proposals/${proposal.id}/start`, { title: titleInput.value, prompt: promptInput.value, agent: agentSelect.value });
        await openChat(current.chat.id);
      } finally {
        startBtn.disabled = readOnly;
      }
    }));
    dismissBtn.addEventListener('click', guard(async () => {
      await api('PATCH', `proposals/${proposal.id}`, { status: 'dismissed' });
      await openChat(current.chat.id);
    }));
    controls.append(dismissBtn, startBtn);
  } else if (proposal.taskChatId) {
    const openBtn = element('button', { type: 'button', textContent: 'Open task' });
    openBtn.addEventListener('click', guard(() => openChat(proposal.taskChatId)));
    controls.append(openBtn);
  }
  const node = element('div', { className: 'proposal-card' }, titleInput, promptInput,
    ...(proposal.reason ? [element('p', { className: 'notice', textContent: proposal.reason })] : []), controls);
  cards.set(proposal.id, { key, node });
  return node;
}

function memoryCard(proposal) {
  const key = JSON.stringify([proposal, readOnly]);
  if (cards.get(proposal.id)?.key === key) return cards.get(proposal.id).node;
  const input = element('input', { type: 'text', value: proposal.text, maxLength: 1000, disabled: readOnly || proposal.status !== 'pending', ariaLabel: 'Suggested project memory' });
  const controls = element('div', { className: 'proposal-actions' });
  if (proposal.status === 'pending') {
    const saveBtn = element('button', { type: 'button', className: 'primary', textContent: 'Save to project memory', disabled: readOnly });
    const dismissBtn = element('button', { type: 'button', className: 'quiet', textContent: 'Dismiss', disabled: readOnly });
    saveBtn.addEventListener('click', guard(async () => {
      saveBtn.disabled = true;
      try {
        await api('POST', `memory-proposals/${proposal.id}/save`, { text: input.value });
        await loadChats();
        await openChat(current.chat.id);
      } finally {
        saveBtn.disabled = readOnly;
      }
    }));
    dismissBtn.addEventListener('click', guard(async () => {
      await api('POST', `memory-proposals/${proposal.id}/dismiss`);
      await openChat(current.chat.id);
    }));
    controls.append(dismissBtn, saveBtn);
  } else {
    controls.append(element('span', { className: 'notice', textContent: 'Saved to project memory' }));
  }
  const node = element('div', { className: 'proposal-card' }, element('small', { className: 'notice', textContent: 'Remember for this project' }), input, controls);
  cards.set(proposal.id, { key, node });
  return node;
}

function answerNodes(run, events, messages) {
  const nodes = [];
  const commands = new Map();
  const step = (node) => {
    if (nodes.at(-1)?.className !== 'steps') nodes.push(element('div', { className: 'steps' }));
    nodes.at(-1).append(node);
  };
  for (const { type, payload } of events) {
    if (type === 'text') nodes.push(...textNodes(withoutBlocks(run, payload.text)));
    if (type === 'notice') nodes.push(element('p', { className: 'notice', textContent: payload.message }));
    if (type === 'tool') step(element('p', {}, `${tools[payload.name]?.[1] ?? payload.name} `, element('code', { textContent: shorten(payload.target) })));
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
    if (!isSide(run)) nodes.push(element('div', { className: 'live' }, ...textNodes(withoutBlocks(run, current.live))));
    nodes.push(element('p', { className: 'working' }, element('i', { className: 'zero' }), element('b', { textContent: secondsOf(run) }), element('span', { textContent: workingLabel(run, events) }), ...(isSide(run) ? [stopButton(run)] : [])));
  }
  if (run.status === 'stopped') nodes.push(element('p', { className: 'notice', textContent: 'You stopped this' }));
  if (run.errorMessage) nodes.push(element('p', { className: 'notice', textContent: run.errorMessage }));
  const latest = run === latestRun();
  if (latest && run.kind === 'chat' && ['failed', 'stopped', 'quota_exhausted'].includes(run.status)) {
    nodes.push(element('div', { className: 'retry' }, ...agents.filter(({ available }) => available).map(({ name }) => {
      const again = name === run.agent;
      const button = element('button', { type: 'button', textContent: again ? 'Try again' : `Send it to ${names[name]}` });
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
  const proposals = (current.proposals ?? []).filter((p) => p.runId === run.id && p.status !== 'dismissed');
  if (proposals.length) {
    nodes.push(element('div', { className: 'proposals' }, ...proposals.map(proposalCard)));
  }
  const memProposals = (current.memoryProposals ?? []).filter((p) => p.runId === run.id && p.status !== 'dismissed');
  if (memProposals.length) {
    nodes.push(element('div', { className: 'proposals' }, ...memProposals.map(memoryCard)));
  }
  const runRequests = (current.requests ?? []).filter((r) => r.runId === run.id);
  if (runRequests.length) {
    nodes.push(permissionCard(run, runRequests));
  }
  const answer = messages.findLast((message) => message.author !== 'user');
  if (answer && !active(run)) {
    if (isSide(run)) nodes.push(element('p', { className: 'notice', textContent: 'The main task has not seen this. Files may have been changing while it was read.' }));
    const foot = element('footer', {}, copyButton(() => answer.text, 'Copy answer'));
    if (latest && run.kind === 'chat') foot.append(reviewButton(run));
    if (!run.replacedAt && !isSide(run)) foot.append(branchButton(run));
    const used = current.used.get(run.id);
    if (used) foot.append(element('small', { textContent: tokens(used), title: tokens(used, whole) }));
    nodes.push(foot);
  }
  return nodes;
}

/** Permission card shown under a finished Claude run when a file read or site was refused. */
function formatRequestBytes(bytes) {
  if (bytes === null || bytes === undefined) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1_048_576) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1_048_576).toFixed(1)} MB`;
}

/** In-memory checkbox selections for pending permission cards, kept across redraws until answered or reloaded. */
const pendingPermissionPicks = new Map();

function permissionCard(run, items) {
  const pending = items.every((item) => item.status === 'pending');
  const card = element('section', { className: 'permission-card', ariaLabel: 'Permission request' });
  // Pressing Enter must never submit or allow anything.
  card.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') event.preventDefault();
  });
  card.append(element('h4', { textContent: 'Claude was stopped from doing this' }));

  const list = element('ul', { className: 'permission-list' });
  const validIds = new Set(items.map((item) => item.id));
  const saved = pending ? pendingPermissionPicks.get(run.id) : null;
  const selected = new Set(saved ? [...saved].filter((id) => validIds.has(id)) : []);
  if (!pending || selected.size === 0) pendingPermissionPicks.delete(run.id);
  else pendingPermissionPicks.set(run.id, selected);
  let allowBtn = null;
  let denyBtn = null;

  for (const item of items) {
    const title = item.kind === 'file' ? 'Read one file' : 'Reach one site';
    const targetText = item.kind === 'file' ? `${item.target} · ${formatRequestBytes(item.size)}` : item.target;
    const note = item.kind === 'file'
      ? 'Claude gets a copy. Its text is sent to Anthropic.'
      : "Commands may also send this chat's files there.";
    const statusText = item.status === 'allowed' ? 'Allowed for one run'
      : item.status === 'denied' ? 'Not allowed'
      : item.status === 'expired' ? 'Expired' : '';

    const detail = element('div', { className: 'permission-item-body' },
      element('strong', { textContent: title }),
      element('code', { className: 'permission-target', textContent: targetText }),
      element('small', { textContent: note }),
      ...(statusText ? [element('small', { className: `permission-status ${item.status}`, textContent: statusText })] : []));

    if (pending) {
      const box = element('input', { type: 'checkbox', checked: selected.has(item.id), disabled: readOnly });
      box.addEventListener('change', () => {
        if (box.checked) selected.add(item.id);
        else selected.delete(item.id);
        if (selected.size) pendingPermissionPicks.set(run.id, selected);
        else pendingPermissionPicks.delete(run.id);
        if (allowBtn) allowBtn.disabled = readOnly || selected.size === 0;
      });
      list.append(element('li', {}, element('label', { className: 'permission-item' }, box, detail)));
    } else {
      list.append(element('li', { className: 'permission-item answered' }, detail));
    }
  }
  card.append(list);

  if (pending) {
    denyBtn = element('button', { type: 'button', className: 'quiet', textContent: "Don't allow", disabled: readOnly });
    allowBtn = element('button', { type: 'button', textContent: 'Allow selected', disabled: readOnly || selected.size === 0 });
    const submit = (ids) => guard(async () => {
      denyBtn.disabled = true;
      allowBtn.disabled = true;
      try {
        await api('POST', `runs/${run.id}/requests`, { allow: ids });
        pendingPermissionPicks.delete(run.id);
        if (current?.chat.id) await openChat(current.chat.id);
      } catch (error) {
        if (current?.chat.id) await openChat(current.chat.id);
        throw error;
      }
    });
    denyBtn.addEventListener('click', submit([]));
    allowBtn.addEventListener('click', () => submit([...selected])());
    card.append(element('footer', { className: 'permission-actions' },
      element('small', { textContent: 'Only for the next run.' }),
      element('div', { className: 'permission-buttons' }, denyBtn, allowBtn)));
  }
  return card;
}

/** A side question has its own, because the one in the message box stops the main task. */
function stopButton(run) {
  const button = element('button', { type: 'button', className: 'quiet', textContent: 'Stop' });
  button.addEventListener('click', guard(async () => {
    button.disabled = true;
    await api('POST', `runs/${run.id}/stop`);
  }));
  return button;
}

/** Copies the open chat, up to a run if there is one, and opens the copy. */
async function branch(upToRunId) {
  const { chat } = await api('POST', `chats/${current.chat.id}/fork`, { upToRunId });
  await openChat(chat.id);
  $('text').focus();
}
function branchButton(run) {
  const button = element('button', { type: 'button', className: 'quiet', textContent: 'Branch from here', title: 'Start a new chat with everything up to this answer', disabled: readOnly });
  button.addEventListener('click', guard(async () => {
    button.disabled = true;
    try {
      await branch(run.id);
    } finally {
      button.disabled = readOnly;
    }
  }));
  return button;
}

const [short, whole] = [new Intl.NumberFormat('en', { notation: 'compact' }), new Intl.NumberFormat('en')];
const tokens = ({ inputTokens, outputTokens }, number = short, cached = 0) =>
  `${number.format(inputTokens)} read${cached ? ` (${number.format(cached)} from cache)` : ''} · ${number.format(outputTokens)} written`;
function drawUsage() {
  const { runs, used } = current;
  const { agents: users, total, missing } = sumUsage(runs, used);
  const line = (name, one) => element('p', { title: one ? tokens(one, whole, one.cachedInputTokens) : '' }, element('b', { textContent: name }),
    element('span', { textContent: one ? tokens(one, short, one.cachedInputTokens) : 'not reported' }));
  $('usage').hidden = !users.length;
  $('usage-list').replaceChildren(...users.map((user) => line(names[user.agent], user.used)),
    ...(users.filter((user) => user.used).length > 1 ? [line('Total', total)] : []),
    ...(missing ? [element('p', { className: 'notice', textContent: `${missing} ${missing === 1 ? 'task' : 'tasks'} did not report usage` })] : []));
}

function reviewButton(run) {
  const others = agents.filter(({ name }) => name !== run.agent);
  const reviewer = others.find(({ available }) => available) ?? others[0];
  const button = element('button', { type: 'button', className: 'quiet', textContent: `Ask ${names[reviewer.name]} to review`, disabled: readOnly || !reviewer.available });
  if (!reviewer.available) button.title = `${names[reviewer.name]} can't review: ${reviewer.problem.message}`;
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
const follows = () => atEnd() && !found.length; // Someone who looks for words is reading, so new text must not move the page.

let figures; // Made with the first answer. Null where they can't be drawn, and then the name is written.
let codexFigure = 'codex';
const figureOf = (agent) => agent === 'codex' ? codexFigure : agent;
function speaker(run, label) {
  if (figures === undefined) figures = createFigures();
  const figure = figures?.(figureOf(run.agent), active(run));
  if (figure) {
    figure.title = names[run.agent];
    // Only the first answer of each agent gets the large one.
    if (current.runs.find(({ agent, replacedAt }) => agent === run.agent && !replacedAt) !== run) figure.classList.add('small');
  }
  return element('h2', {}, ...(figure ? [figure] : []), element('span', { className: figure ? 'unseen' : '', textContent: names[run.agent] }), ...(label ? [' ', element('small', { textContent: label })] : []));
}

const canEdit = () => current && !readOnly && !current.chat.workspaceMissing && !current.runs.some(active) && !(current.queued?.length);
const editors = new Map(); // Messages that are being edited, by run ID. The page is drawn often, and must not lose what was typed.
function rememberButton(text) {
  const button = element('button', { type: 'button', className: 'quiet', textContent: 'Remember this' });
  button.addEventListener('click', guard(() => openMemory(text)));
  return button;
}
function editButton(run, text) {
  const button = element('button', { type: 'button', className: 'quiet edit', textContent: 'Edit' });
  button.addEventListener('click', () => {
    const editor = editorNode(run, text);
    editors.set(run.id, editor);
    draw();
    fit(editor.area);
    editor.area.focus();
  });
  return element('footer', {}, button);
}
function editorNode(run, text) {
  const area = element('textarea', { value: text, rows: 1, maxLength: 200_000, ariaLabel: 'Edit your message' });
  const back = element('input', { type: 'checkbox', disabled: true });
  const choice = element('label', { className: 'check' }, back, 'Also bring the folder back to before this message');
  const reason = element('p', { className: 'notice', hidden: true, textContent: run.inCopy ? 'This task worked in a copy, so the project folder has nothing to bring back' : 'The restore point is gone. They are kept for 30 days' });
  const undo = element('button', { type: 'button', textContent: 'Undo restore' });
  const restored = element('div', { className: 'restored', hidden: true }, element('p', { className: 'notice', textContent: 'The folder is back to how it was before this message.' }), undo);
  const about = element('p', { className: 'notice' });
  const cancel = element('button', { type: 'button', textContent: 'Cancel' });
  const submit = element('button', { type: 'submit', textContent: 'Send again' });
  const node = element('form', { className: 'editor' }, area,
    about, choice, reason, restored,
    element('div', { className: 'actions' }, cancel, submit));
  let available = false;
  const refresh = (undone = false) => {
    if (undone) restored.hidden = true;
    submit.disabled = sending || !canEdit() || !area.value.trim();
    undo.disabled = sending || !canEdit();
    cancel.disabled = area.readOnly = sending;
    back.disabled = sending || !available;
    choice.hidden = !restored.hidden;
    about.textContent = `Everything after this message is replaced.${back.checked || !restored.hidden ? '' : ' Files stay as they are now.'}`;
  };
  const findRestorePoint = async () => {
    const point = await api('GET', `runs/${run.id}/restore`);
    available = point.available;
    if (!available) back.checked = false;
    reason.hidden = available;
    refresh();
    return point;
  };
  guardQuietly(findRestorePoint)();
  back.addEventListener('change', () => refresh());
  /** Works on this chat, and then shows what is really saved. */
  const work = (action) => guard(async () => {
    const { id } = current.chat;
    sending = true;
    refresh();
    drawComposer();
    try {
      await action(id);
    } finally {
      sending = false;
      refresh();
      if (current?.chat.id === id) await openChat(id);
      else drawComposer();
    }
  })();
  undo.addEventListener('click', () => {
    if (!confirm(UNDO_RESTORE)) return;
    void work(async () => {
      await api('POST', `runs/${run.id}/restore`, { undo: true });
      restored.hidden = true;
    });
  });
  const close = () => {
    if (sending) return;
    editors.delete(run.id);
    draw();
    $('log').querySelector(`[data-run="${run.id}"] .edit`)?.focus();
  };
  cancel.addEventListener('click', close);
  area.addEventListener('input', () => { fit(area); refresh(); });
  area.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return; // As in the message box.
    if (event.key === 'Escape') { event.preventDefault(); return close(); }
    if (event.key !== 'Enter' || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (!submit.disabled) node.requestSubmit();
  });
  node.addEventListener('submit', guard(async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    if (!agents.some((item) => item.name === agent && item.available)) throw new Error('No agent is ready yet. The bottom of the sidebar says what to do');
    const message = { agent, ...chosen[agent], text: area.value, replaces: run.id };
    await work(async (id) => {
      if (back.checked) {
        const { available: ready, otherChats } = await findRestorePoint();
        if (!ready) throw new Error('The restore point is gone, so nothing was sent');
        const others = otherChats ? ` ${otherChats} other ${otherChats === 1 ? 'chat has' : 'chats have'} worked in this folder since then.` : '';
        if (!confirm(`Bring the whole folder back to how it was before this message? Every later change in it will be undone, including your own.${others}`)) return;
        await api('POST', `runs/${run.id}/restore`, {});
        back.checked = false; // A second try must not restore again, or the undo would lead back to here.
        restored.hidden = false;
      }
      try {
        await api('POST', `chats/${id}/messages`, message);
      } catch (error) {
        throw restored.hidden ? error : new Error(`The files are back to how they were before this message, but it was not sent. ${error.message}`);
      }
      editors.delete(run.id);
    });
  }));
  return { node, area, refresh };
}

/** Replaced runs are folded where they were. An edit of an earlier message can hold older folds. */
function runNodes(runs, inside) {
  const nodes = [];
  for (let i = 0; i < runs.length; i++) {
    const { replacedAt } = runs[i];
    if (!replacedAt || replacedAt === inside) {
      nodes.push(runNode(runs[i]));
      continue;
    }
    const last = runs.findLastIndex((run) => run.replacedAt === replacedAt);
    const count = runs.filter((run) => run.replacedAt === replacedAt && current.messages.some((message) => message.runId === run.id && message.author === 'user')).length;
    const fold = element('details', { className: 'replaced' },
      element('summary', { textContent: `${count} earlier ${count === 1 ? 'message was' : 'messages were'} replaced` }), ...runNodes(runs.slice(i, last + 1), replacedAt));
    fold.dataset.run = `replaced ${replacedAt}`;
    nodes.push(fold);
    i = last;
  }
  return nodes;
}

function runNode(run) {
  const { messages, events, attachments } = current;
  const mine = messages.filter((message) => message.runId === run.id);
  const label = [run.kind === 'review' && 'Review', isSide(run) && 'Aside', run.model && modelName(run.model), run.effort && `${efforts[run.effort]} effort`].filter(Boolean).join(' · ');
  const asked = mine.find((message) => message.author === 'user');
  const editor = asked && !run.replacedAt ? editors.get(run.id) : undefined;
  // The answer below has an undo of its own.
  editor?.refresh(!sending && events.findLast((event) => event.runId === run.id && event.type === 'restore')?.payload.undo);
  const node = element('section', { className: 'turn' },
    element('p', { className: 'time' }, element('time', { textContent: when(run.createdAt) })),
    ...(asked ? [element('article', { className: `user ${asked.text.length > 280 ? 'long' : asked.text.length > 90 ? 'medium' : ''}` },
      element('h2', { className: 'unseen', textContent: names.user }),
      run.origin === 'report'
        ? element('details', { className: 'report' }, element('summary', { textContent: 'Report from tasks' }), element('p', { textContent: asked.text }))
        : element('p', { textContent: asked.text, hidden: Boolean(editor) }),
      ...attachments.filter((file) => file.runId === run.id).map((file) => element('p', { className: 'notice', textContent: `Attached: ${file.files != null ? `${file.name} (${file.files} ${file.files === 1 ? 'file' : 'files'})` : file.name}` })),
      ...(editor ? [editor.node] : [
        ...(!run.replacedAt && !isSide(run) && run.origin !== 'report' && canEdit() ? [editButton(run, asked.text)] : []),
        ...(!readOnly && run.origin !== 'report' ? [rememberButton(asked.text)] : []),
      ]))] : []),
    element('article', { className: run.agent },
      speaker(run, label),
      ...answerNodes(run, events.filter((event) => event.runId === run.id), mine)));
  node.dataset.run = run.id;
  return node;
}

const shownTurns = () => [...$('log').querySelectorAll(':scope > .turn')].slice(-40);
/** One mark for each question, to jump to it. */
function drawRail() {
  const turns = shownTurns(); // shortcut: only the last 40 questions, until someone misses the older ones
  $('rail').hidden = turns.length < 2;
  $('rail').replaceChildren(...turns.map((turn) => {
    const name = (turn.querySelector('.user p') ?? turn.querySelector('h2')).textContent.slice(0, 80);
    const button = element('button', { type: 'button', ariaLabel: name }, element('span', { textContent: name }));
    button.addEventListener('click', () => $('log').scrollTo({ top: turn.offsetTop - 12, behavior: calm.matches ? 'auto' : 'smooth' }));
    return button;
  }));
  markRail();
}
function markRail() {
  const turns = shownTurns();
  const line = $('log').scrollTop + $('log').clientHeight * 0.4;
  const now = atEnd() ? turns.length - 1 : Math.max(0, turns.findLastIndex((turn) => turn.offsetTop <= line));
  [...$('rail').children].forEach((button, i) => { if (i === now) button.setAttribute('aria-current', 'true'); else button.removeAttribute('aria-current'); });
}
const calm = matchMedia('(prefers-reduced-motion: reduce)');
$('log').addEventListener('scroll', () => {
  markRail();
  water?.scroll($('log').scrollTop / Math.max(1, $('log').clientHeight));
}, { passive: true });
$('work').addEventListener('scroll', () => {
  water?.scroll($('work').scrollTop / Math.max(1, $('work').clientHeight));
}, { passive: true });
$('library').addEventListener('scroll', () => {
  water?.scroll($('library').scrollTop / Math.max(1, $('library').clientHeight));
}, { passive: true });

/** Every fold in the chat, by its run and its place there, so the open ones stay open when others are added. */
const folds = () => new Map([...$('log').querySelectorAll('details')].map((node) => {
  const owner = node.closest('[data-run]');
  return [`${owner.dataset.run} ${[...owner.querySelectorAll('details')].indexOf(node)}`, node];
}));

function draw() {
  drawComposer();
  if (!current) return;
  const { chat, runs } = current;
  water?.aura(runs.findLast(active)?.agent ?? null);
  const log = $('log');
  const follow = follows();
  const opened = new Set([...folds()].flatMap(([key, node]) => (node.open ? [key] : [])));
  const writing = document.activeElement?.closest('.editor, .proposal-card') && document.activeElement;
  $('title').textContent = chat.title;
  document.title = chat.title || 'Protheon';
  const project = projectOf(chat);
  $('workspace').textContent = (project ? `${project.name} · ` : '') + (ownFolder(chat.workspace) ? `${chat.workspace === project?.workspace ? 'The project folder' : 'Its own folder'} in ~/Samut` : chat.workspace);
  $('workspace').title = chat.workspace;
  $('star').setAttribute('aria-pressed', chat.starred);
  current.used = usageOfRuns(runs, current.events);
  log.replaceChildren(...runNodes(runs));
  for (const [key, node] of folds()) node.open = opened.has(key);
  if (writing?.isConnected) writing.focus({ preventScroll: true });
  if (follow) log.scrollTop = log.scrollHeight;
  findAgain();
  drawRail();
  drawUsage();
  $('missing').hidden = !chat.workspaceMissing;
  drawCopyReview();
  const isCoord = chat.role === 'coordinator';
  $('toggle-tasks').hidden = !isCoord;
  $('stop-project').hidden = !isCoord || !chat.projectId;
  if (isCoord) {
    const waitingCount = (current.tasks ?? []).filter((t) => t.group === 'waiting').length;
    $('toggle-tasks').textContent = waitingCount ? `Tasks (${waitingCount})` : 'Tasks';
    const busyCount = (current.tasks ?? []).filter((t) => t.group === 'working' || t.group === 'queued').length;
    $('stop-project').disabled = !busyCount && !runs.some(active);
    if (!$('panel').hidden && shown.tasks) drawTasksPanel();
  }
  $('reveal').hidden = !native || chat.workspaceMissing;
  $('delete').disabled = readOnly || runs.some(active);
  $('branch').disabled = readOnly || runs.every(active);
  for (const id of ['rename', 'star', 'move', 'choose-folder']) $(id).disabled = readOnly;
  $('move').hidden = chat.role !== 'chat';
  if (readOnly) log.querySelectorAll('.retry button, .files > button').forEach((button) => { button.disabled = true; });
}

let livePaint = 0;
/** Text arrives many times a second, so only its own part is drawn again. */
function drawLive() {
  livePaint ||= requestAnimationFrame(() => {
    livePaint = 0;
    const node = $('log').querySelector('.live');
    const run = mainWork();
    if (!node || !run) return;
    const follow = follows();
    node.replaceChildren(...textNodes(current.live));
    node.closest('[data-run]').querySelector('.working span').textContent = workingLabel(run, current.events.filter((event) => event.runId === run.id));
    if (follow) $('log').scrollTop = $('log').scrollHeight;
    findAgain();
  });
}

/* Words in the open chat */

let found = []; // A range for each match, in the order of the page.
let foundAt = -1;
/** The text of questions, answers and commands, in blocks that a match can't cross. */
function textBlocks() {
  const blocks = [];
  let last;
  const walker = document.createTreeWalker($('log'), NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const { parentElement: parent } = walker.currentNode;
    if (parent.closest('button, header, footer, .time, article > h2, .working, .files, .editor, .replaced > summary, [hidden], summary span')) continue;
    const block = parent.closest('p, h3, h4, h5, h6, li, th, td, pre, summary');
    if (block !== last) blocks.push([]);
    last = block;
    blocks.at(-1).push(walker.currentNode);
  }
  return blocks;
}
function readFound() {
  found = textBlocks().flatMap((nodes) => findText(nodes.map((node) => node.data), $('find-text').value).map(([start, end]) => {
    const range = new Range();
    range.setStart(nodes[start[0]], start[1]);
    range.setEnd(nodes[end[0]], end[1]);
    return range;
  }));
}
/** A match inside something closed counts as being where that is. */
function firstOnScreen() {
  const { top } = $('log').getBoundingClientRect();
  const first = found.findIndex((range) => (range.startContainer.parentElement.closest('details:not([open])') ?? range).getBoundingClientRect().bottom > top);
  return found.length ? Math.max(0, first) : -1;
}
function markFound() {
  const count = found.length ? `${foundAt + 1} of ${found.length}` : $('find-text').value.trim() ? 'No matches' : '';
  if ($('find-count').textContent !== count) $('find-count').textContent = count; // Or it is read out again.
  for (const id of ['find-back', 'find-next']) $(id).disabled = !found.length;
  if (!CSS.highlights) return;
  const [all, now] = [new Highlight(), new Highlight()];
  found.forEach((range, i) => (i === foundAt ? now : all).add(range));
  CSS.highlights.set('found', all);
  CSS.highlights.set('found-now', now);
}
/** Scrolls the page and every box around the match, but only as far as it is out of sight. */
function showFound() {
  const range = found[foundAt];
  if (!range) return;
  // A match in a command can be inside a fold of replaced messages.
  for (let fold = range.startContainer.parentElement.closest('details'); fold; fold = fold.parentElement.closest('details')) fold.open = true;
  const bar = $('find').getBoundingClientRect();
  for (let box = range.startContainer.parentElement; ; box = box.parentElement) {
    const [at, view] = [range.getBoundingClientRect(), box.getBoundingClientRect()];
    const covered = box === $('log') && at.right > bar.left && at.top < bar.bottom;
    if (covered || at.top < view.top || at.bottom > view.bottom) box.scrollTop += at.top - view.top - box.clientHeight / 2;
    if (at.left < view.left || at.right > view.right) box.scrollLeft += at.left - view.left - box.clientWidth / 2;
    if (box === $('log')) break;
  }
}
function find() {
  readFound();
  foundAt = firstOnScreen();
  markFound();
  showFound();
}
function step(by) {
  if (!found.length) return;
  foundAt = (foundAt + by + found.length) % found.length;
  markFound();
  showFound();
  // shortcut: without highlights (Safari before 17.2) only a match reached with Enter is marked, because a selection ends the typing.
  if (!CSS.highlights) getSelection().setBaseAndExtent(found[foundAt].startContainer, found[foundAt].startOffset, found[foundAt].endContainer, found[foundAt].endOffset);
}
/** After the page is drawn again the old places are gone. New text comes last, so the same number is the same match. */
function findAgain() {
  if ($('find').hidden) return;
  readFound();
  foundAt = foundAt < 0 ? firstOnScreen() : Math.min(foundAt, found.length - 1);
  markFound();
}
function closeFind() {
  $('find').hidden = true;
  $('find-text').value = '';
  found = [];
  foundAt = -1;
  markFound();
}
function leaveFind() {
  closeFind();
  $('text').focus();
}
$('open-find').addEventListener('click', () => {
  if (!current || document.querySelector('dialog[open]')) return;
  $('find').hidden = false;
  $('find-text').select();
  $('find-text').focus();
  if (!$('find-text').value) markFound();
});
$('find-text').addEventListener('input', find);
$('find-text').addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  step(event.shiftKey ? -1 : 1);
});
$('find-back').addEventListener('click', () => step(-1));
$('find-next').addEventListener('click', () => step(1));
$('find-close').addEventListener('click', leaveFind);
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || $('find').hidden || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
  if (event.target !== $('search') && !document.querySelector('dialog[open], :popover-open')) leaveFind();
});

const queueEditors = new Map();
function drawQueue() {
  const items = current?.queued ?? [];
  $('queue').hidden = !items.length;
  if (!items.length) {
    queueEditors.clear();
    $('queue').replaceChildren();
    return;
  }
  const paused = !mainWork() && items.some((item) => item.paused);
  const head = element('div', { className: 'queue-head' },
    element('span', { textContent: paused ? `Paused (${items.length})` : `Queued (${items.length})` }));
  if (paused) {
    const resume = element('button', { type: 'button', className: 'quiet', textContent: 'Send next', disabled: readOnly });
    resume.addEventListener('click', guard(async () => {
      const { id } = current.chat;
      resume.disabled = true;
      await api('POST', `chats/${id}/continue`);
      if (current?.chat.id === id) await openChat(id);
    }));
    head.append(resume);
  }
  const list = element('ul', { className: 'queue-list' }, ...items.map((item) => {
    const files = (current.attachments ?? []).filter((f) => f.queuedId === item.id);
    const editingText = queueEditors.get(item.id);
    const row = element('li', {});
    row.append(element('span', { className: 'queue-agent', textContent: names[item.agent] ?? item.agent }));
    if (editingText !== undefined) {
      const area = element('textarea', { rows: 2, value: editingText, ariaLabel: 'Edit queued message' });
      area.dataset.queued = item.id;
      area.addEventListener('input', () => queueEditors.set(item.id, area.value));
      const save = element('button', { type: 'button', className: 'quiet', textContent: 'Save', disabled: readOnly });
      save.addEventListener('click', guard(async () => {
        const text = area.value.trim();
        if (!text) return;
        const { id } = current.chat;
        await api('PATCH', `queued/${item.id}`, { text });
        queueEditors.delete(item.id);
        if (current?.chat.id === id) await openChat(id);
      }));
      const cancel = element('button', { type: 'button', className: 'quiet', textContent: 'Cancel' });
      cancel.addEventListener('click', () => { queueEditors.delete(item.id); drawQueue(); });
      row.append(area, save, cancel);
    } else {
      const label = files.length ? `${item.text} (${files.map((f) => f.name).join(', ')})` : item.text;
      row.append(element('span', { className: 'queue-text', textContent: label, title: label }));
      const edit = element('button', { type: 'button', className: 'quiet', textContent: 'Edit', disabled: readOnly });
      edit.addEventListener('click', () => { queueEditors.set(item.id, item.text); drawQueue(); });
      const remove = element('button', { type: 'button', className: 'quiet', textContent: 'Remove', disabled: readOnly });
      remove.addEventListener('click', guard(async () => {
        const { id } = current.chat;
        await api('DELETE', `queued/${item.id}`);
        queueEditors.delete(item.id);
        if (current?.chat.id === id) await openChat(id);
      }));
      row.append(edit, remove);
    }
    if (item.problem) row.append(element('p', { className: 'queue-problem', textContent: item.problem }));
    return row;
  }));
  const writing = $('queue').contains(document.activeElement) && document.activeElement.dataset.queued;
  const caret = writing && document.activeElement.selectionStart;
  $('queue').replaceChildren(head, list);
  const area = writing && [...list.querySelectorAll('textarea')].find((node) => node.dataset.queued === writing);
  if (area) { area.focus({ preventScroll: true }); area.setSelectionRange(caret, caret); }
}

let picked = null; // { file, data } picked from HTML preview for the next message.
let picking = false;
let pickTimer = 0;
let previewFrame = null;
let previewAbort = null;
function cancelPreview() {
  if (previewAbort) {
    previewAbort.abort();
    previewAbort = null;
  }
}
function stopPicking(notifyFrame = true) {
  picking = false;
  clearTimeout(pickTimer);
  pickTimer = 0;
  $('panel-pick').setAttribute('aria-pressed', 'false');
  if (notifyFrame && previewFrame?.contentWindow) {
    previewFrame.contentWindow.postMessage({ type: 'protheon-pick', active: false }, '*');
  }
}
function drawPicked() {
  $('picked').hidden = !picked;
  if (!picked) {
    $('picked').replaceChildren();
    return;
  }
  const head = element('div', { className: 'picked-head' },
    element('span', { textContent: pickedChipLabel(picked.file, picked.data) }));
  const remove = element('button', { type: 'button', className: 'quiet', textContent: '×', ariaLabel: 'Remove picked element' });
  remove.addEventListener('click', () => { picked = null; drawPicked(); });
  head.append(remove);
  const detail = element('details', {},
    element('summary', { textContent: 'Show details' }),
    element('pre', { textContent: JSON.stringify(picked.data, null, 2) }));
  $('picked').replaceChildren(head, detail);
}
window.addEventListener('message', (event) => {
  if (!picking || !previewFrame || event.source !== previewFrame.contentWindow) return;
  const msg = event.data;
  if (msg?.type === 'protheon-pick-ready') {
    clearTimeout(pickTimer);
    pickTimer = 0;
    return;
  }
  if (msg?.type === 'protheon-pick-cancel') {
    stopPicking(false);
    return;
  }
  const clean = sanitizePicked(msg);
  if (!clean || !shown.file) return;
  stopPicking(false);
  picked = { file: shown.file, data: clean };
  drawPicked();
  $('text').focus();
});

function drawComposer() {
  drawQueue();
  drawPicked();
  const files = current ? current.attachments.filter((file) => !file.runId && !file.queuedId) : draft.files;
  $('attached').replaceChildren(...files.map((file) => {
    const remove = element('button', { type: 'button', textContent: '×', ariaLabel: `Remove ${file.name}` });
    remove.addEventListener('click', guard(async () => {
      if (current) {
        await api('DELETE', `attachments/${file.id}`);
        current.attachments = current.attachments.filter(({ id }) => id !== file.id);
      } else draft.files = draft.files.filter((other) => other !== file);
      draw();
    }));
    const label = file.files != null ? `${file.name} (${file.files} ${file.files === 1 ? 'file' : 'files'})` : file.name;
    return element('li', {}, label, remove);
  }));
  $('pdf-hint').hidden = !files.some((file) => file.files == null && /\.pdf$/i.test(file.name));
  if (!files.length) $('left-out').textContent = '';
  const folder = current ? current.chat.workspace : draft.folder;
  $('folder').hidden = Boolean(current ? current.chat.projectId : draft.project); // The project has settled it.
  $('folder-name').textContent = !folder ? 'New folder' : ownFolder(folder) ? 'Its own folder' : folder.split('/').at(-1);
  $('folder').title = folder || 'Protheon will make a new folder in ~/Samut. Click to choose one of yours.';
  $('network').checked = current ? current.chat.network : draft.network;
  for (const id of ['network', 'attach', 'attach-folder', 'folder']) $(id).disabled = readOnly;
  const working = Boolean(mainWork());
  $('stop').hidden = !working;
  $('stop').disabled = false;
  const typed = Boolean($('text').value.trim());
  $('aside').hidden = !working || !typed;
  $('aside').disabled = sending || readOnly || current?.runs.some((run) => active(run) && isSide(run)) || !$('text').value.trim();
  $('send').hidden = working && !typed;
  if (working && typed) $('folder').hidden = true; // It can't change now, and the row has no room for it.
  $('send').title = working ? 'Queue' : 'Send';
  $('send').setAttribute('aria-label', working ? 'Queue' : 'Send');
  $('send').disabled = sending || readOnly || Boolean(current?.chat.workspaceMissing) || !$('text').value.trim();
  drawLimit();
}

function drawPickers() {
  const usable = agents.filter((item) => item.available || item.checking);
  if (!usable.some(({ name }) => name === agent) && usable.length) agent = usable[0].name;
  $('agents').replaceChildren($('agents').querySelector('legend'), ...agents.map(({ name, available: ready, checking, problem }) => {
    const input = element('input', { type: 'radio', name: 'agent', value: name, className: 'unseen', checked: name === agent, disabled: !ready && !checking });
    input.addEventListener('change', () => { agent = name; drawPickers(); });
    return element('label', { className: name, title: checking ? 'Checking…' : problem?.message ?? '' }, input, names[name]);
  }));
  drawTuner();
  drawLimit();
}

/* The warning before a limit ends the work. It never stops a message or changes the agent by itself. */

const closedLimits = {}; // By agent, until the window resets or the app closes.
let shownLimit = '';
function drawLimit() {
  const warning = quotaWarning({ quotas, agents, agent, closed: closedLimits[agent], now: Date.now() });
  if (JSON.stringify([agent, warning]) === shownLimit) return; // Said once, and the focus stays on a button.
  shownLimit = JSON.stringify([agent, warning]);
  const { full, window, instead } = warning ?? {};
  const limit = window ? `${span(window.minutes)} limit` : 'limit';
  $('limit-text').textContent = !warning ? '' : [
    full ? `${names[agent]} has reached its ${limit}.` : `${names[agent]} has used ${Math.round(window.usedPercent)}% of its ${limit}.`,
    window?.resetsAt && `It resets on ${when(window.resetsAt)}.`,
  ].filter(Boolean).join(' ');
  $('limit-close').hidden = !warning;
  $('limit-switch').hidden = !instead;
  $('limit-switch').textContent = instead ? `Use ${names[instead.name]} instead${instead.known ? '' : ' (usage unknown)'}` : '';
  $('limit-switch').onclick = () => { agent = instead.name; drawPickers(); $('text').focus(); };
  $('limit-close').onclick = () => { closedLimits[agent] = { until: window?.resetsAt, full }; drawLimit(); $('text').focus(); };
}

/* The model and effort of the next message */

const nameOf = ({ family, version }) => `${family} ${version}`.trim();
const modelName = (id) => {
  const known = Object.values(models).flat().find((model) => model.id === id);
  return known ? nameOf(known) : id;
};
let defaultModels = { chat: { claude: null, codex: null, gemini: null }, coordinator: { claude: null, codex: null, gemini: null }, schedule: { claude: null, codex: null, gemini: null } };
const defaultModelScopes = [
  ['chat', 'Normal chats'],
  ['coordinator', 'Coordinator & sub-tasks'],
  ['schedule', 'Scheduled tasks'],
];
const activeChatScope = () => (current?.chat.role === 'coordinator' || current?.chat.role === 'task' ? 'coordinator' : 'chat');
function effectiveDefaultModel(agentName, scope = activeChatScope()) {
  const offered = models[agentName] ?? [];
  const standard = offered.find((model) => model.standard) ?? null;
  const savedId = defaultModels?.[scope]?.[agentName] ?? null;
  if (!savedId) return { model: standard, id: standard?.id ?? null };
  if (offered.length > 0) {
    const found = offered.find((model) => model.id === savedId && !model.locked);
    return found ? { model: found, id: found.id } : { model: standard, id: standard?.id ?? null };
  }
  return { model: null, id: savedId };
}
function drawTuner() {
  const mine = chosen[agent];
  const offered = models[agent] ?? [];
  if (offered.some((model) => model.locked && model.id === mine.model)) mine.model = '';
  const { model: fallbackModel, id: fallbackId } = effectiveDefaultModel(agent);
  const other = mine.model && !offered.some((model) => model.id === mine.model);
  const using = offered.find((model) => model.id === mine.model) ?? (mine.model ? null : fallbackModel);
  const levels = Object.keys(efforts).filter((level) => !using || using.efforts.includes(level));
  if (!levels.includes(mine.effort)) mine.effort = '';

  const focused = $('tuner').contains(document.activeElement) && document.activeElement.id;
  const option = (kind, value, label, disabled = false) => {
    const input = element('input', { type: 'radio', name: `next-${kind}`, id: `${kind}-${value || 'standard'}`, value, className: 'unseen', checked: value === mine[kind], disabled });
    input.addEventListener('change', () => { mine[kind] = value; drawTuner(); });
    return element('label', {}, input, label);
  };
  const row = (name, about, ...options) => element('div', { className: 'family' }, element('p', {}, element('b', { textContent: name }), element('small', { textContent: about })), element('div', {}, ...options));
  const custom = element('input', { id: 'model-name', ariaLabel: 'Name of another model', maxLength: 64, placeholder: 'Another model by its full name', autocomplete: 'off', spellcheck: false, value: other ? mine.model : '' });
  custom.addEventListener('change', () => { mine.model = custom.value.trim(); drawTuner(); });
  const defaultAbout = fallbackModel ? `Now ${nameOf(fallbackModel)}` : fallbackId ? `Now ${fallbackId}` : `Chosen by ${names[agent]}`;
  $('models').replaceChildren($('models').querySelector('legend'),
    row('Default', defaultAbout, option('model', '', 'Default')),
    ...[...new Set(offered.map((model) => model.family))].map((family) => {
      const versions = offered.filter((model) => model.family === family);
      return row(family, versions[0].about, ...versions.map(({ id, version, locked }) => option('model', id, version || 'Latest', locked)));
    }), custom);
  $('efforts').hidden = !levels.length;
  $('efforts').replaceChildren($('efforts').querySelector('legend'), ...['', ...levels].map((level) => option('effort', level, efforts[level] ?? 'Auto')));
  if (focused) $(focused)?.focus();
  const shown = (mine.model ? modelName(mine.model) : fallbackModel ? nameOf(fallbackModel) : fallbackId ?? 'Model').replace(`${names[agent]} `, ''); // The switch beside it names the agent.
  $('tuned').textContent = [shown, efforts[mine.effort]].filter(Boolean).join(' · ');
}
/** Opens upward from its button, inside the window. */
function placeTuner() {
  const [button, bar] = [$('tune').getBoundingClientRect(), $('desk').getBoundingClientRect()];
  const width = Math.min(400, bar.width - 24);
  Object.assign($('tuner').style, {
    width: `${width}px`, bottom: `${innerHeight - button.top + 10}px`, maxHeight: `${button.top - 48}px`,
    left: `${Math.max(bar.left + 12, Math.min(button.right - width, bar.right - 12 - width))}px`,
  });
}
$('tuner').addEventListener('beforetoggle', (event) => { if (event.newState === 'open') placeTuner(); });
addEventListener('resize', () => { if ($('tuner').matches(':popover-open')) placeTuner(); });

/** A folder that Protheon made is named by an ID, which says nothing. */
const ownFolder = (path) => /\/[0-9a-f-]{36}$/.test(path);

function showPage(page) {
  $('home').hidden = false;
  for (const id of ['log', 'heading', 'chat-actions']) $(id).hidden = page !== 'chat';
  if (page !== 'chat') $('rail').hidden = true;
  $('work').hidden = page !== 'work';
  $('library').hidden = page !== 'library';
  const overview = page === 'work' || page === 'library';
  for (const id of ['composer', 'hint']) $(id).hidden = overview; // A message there would have no chat to go to.
  for (const [id, name] of [['open-work', 'work'], ['open-library', 'library']]) {
    if (page === name) $(id).setAttribute('aria-current', 'page');
    else $(id).removeAttribute('aria-current');
  }
  $('desk').dataset.page = page;
  if (page !== 'chat') document.title = 'Protheon';
  if (page === 'home' || page === 'library') water?.aura(null);
  if (page !== 'chat') water?.scroll(0);
  // During startup openApp() owns the ice-melt animation; switching early would race it.
  if (!document.body.classList.contains('entering')) openWater(page);
}

/* The first page: the water, a greeting and the latest chats. It works without the water. */
let water = null;
let leaving = null;
const ideas = ['Make a web page about ', 'Explain what is in this folder', 'Turn my notes into a table: '];
function recentNode(small, text, action) {
  const button = element('button', { type: 'button', title: text }, element('small', { textContent: small }), element('span', { textContent: text }));
  button.addEventListener('click', guard(action));
  return element('li', {}, button);
}
/** The time today, and the date before that. */
function whenOf(at) {
  const date = new Date(at);
  return date.toDateString() === new Date().toDateString() ? date.toTimeString().slice(0, 5) : date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}
function drawWelcome() {
  const project = projectOf({ projectId: draft.project });
  const latest = project ? chats.filter((chat) => chat.projectId === project.id) : chats;
  $('greeting').textContent = project?.name ?? 'What shall we write today?';
  $('count').textContent = latest.length ? `${latest.length} ${latest.length === 1 ? 'chat' : 'chats'}${project ? ' in this project' : ', kept on this computer'}` : project ? 'No chats in this project yet' : 'Claude, Codex and Gemini in one notebook';
  $('recent').ariaLabel = latest.length ? 'Latest chats' : 'Ideas to start with';
  $('recent').replaceChildren(...latest.length
    ? latest.slice(0, 3).map(({ id, title, updatedAt }) => recentNode(whenOf(updatedAt), title, () => openChat(id)))
    : ideas.map((idea) => recentNode('Try this', idea.trim(), () => { $('text').value = idea; $('text').focus(); fit(); drawComposer(); })));
}
function openWater(page = $('desk').dataset.page || 'home') {
  water ??= createWater($('water'), document.querySelector('.welcome'));
  if (!water) return;
  $('home').classList.add('drawn');
  setTheme();
  guardQuietly(() => water.scene(page))();
}
/** Freezes the water before the chat takes its place. */
const closeWater = () => leaving ??= (async () => {
  if (!current && water) {
    $('home').classList.add('leaving');
    await water.hide();
    $('home').classList.remove('leaving');
  }
  leaving = null;
})();

/** Opening the app: a zero is drawn and counted up to 99 while Protheon gets ready, then the water opens. */
function openApp() {
  let [ready, shown, hurry, last] = [0, 0, false, performance.now()];
  const hasten = () => { hurry = true; };
  document.body.classList.add('entering', 'wide');
  water ??= createWater($('water'), document.querySelector('.welcome'));
  if (water) $('home').classList.add('drawn');
  for (const type of ['pointerdown', 'keydown']) addEventListener(type, hasten);
  let done;
  const drawn = new Promise((resolve) => { done = resolve; });
  // A timer, because a hidden window gets no animation frames and would never finish.
  const timer = setInterval(() => {
    const dt = (performance.now() - last) / 1000;
    last = performance.now();
    if (ready < 0.7) ready += (0.7 - ready) * (1 - Math.exp(-dt / 0.25));
    const pace = shown < 0.7 ? 0.28 : 0.42;
    shown = calm.matches || hurry ? ready : Math.min(ready, shown + dt / pace);
    $('loading').firstElementChild.textContent = String(Math.floor(shown * 99)).padStart(2, '0');
    $('loading').ariaValueNow = Math.floor(shown * 100);
    guardQuietly(async () => water?.load(shown))();
    if (shown === 1) stop();
  }, 16);
  const stop = () => {
    clearInterval(timer);
    for (const type of ['pointerdown', 'keydown']) removeEventListener(type, hasten);
    done();
  };
  const say = (text) => { $('loading').lastElementChild.textContent = text; };
  $('loading').hidden = false;
  say('Starting');
  return {
    step(value, text) { ready = value; say(text); return value === 1 ? drawn : undefined; },
    leave() {
      stop();
      document.body.classList.remove('entering');
      setTimeout(() => { document.body.classList.remove('wide'); $('loading').hidden = true; }, calm.matches ? 0 : 900);
    },
  };
}
async function whenReady() {
  for (;;) {
    try {
      return await api('GET', 'status');
    } catch (error) {
      if (error.code !== 'starting') throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

/** The first page, or the page of a project. */
async function goHome(project = null) {
  if (project) Object.assign(draft, { project: project.id, folder: project.workspace });
  else if (draft.project) Object.assign(draft, { project: null, folder: '' });
  if (project?.agent) {
    agent = project.agent;
    drawPickers();
  }
  loading++;
  current = null;
  picked = null;
  history.replaceState(null, '', '/');
  closePanel();
  closeFind();
  $('missing').hidden = true;
  showPage('home');
  draw();
  drawTuner();
  $('text').focus();
  await loadChats();
  openWater();
  ensureStream();
}

/* The page with all work */

function workedFor(since) {
  const seconds = Math.max(0, Math.floor((Date.now() - since) / 1000));
  const [hours, minutes] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60];
  return [...(hours ? [hours, String(minutes).padStart(2, '0')] : [minutes]), String(seconds % 60).padStart(2, '0')].join(':');
}
function workNode(chat) {
  const { agent: by, kind, status, errorMessage, startedAt, endedAt } = chat.lastRun;
  const who = `${status === 'stopped' ? 'Stopped · ' : ''}${names[by]}${kind === 'review' ? ' · Review' : ''} · `;
  const about = element('small', { className: 'about' }, who);
  if (status === 'running' && startedAt) {
    const time = element('span', { textContent: workedFor(startedAt) });
    time.dataset.since = startedAt;
    about.append(time);
  } else about.append(active(chat.lastRun) ? 'Waiting in line' : whenOf(endedAt));
  const project = projectOf(chat);
  const button = element('button', { type: 'button' }, element('strong', { textContent: chat.title }), about,
    ...(project ? [element('small', { textContent: project.name })] : []),
    ...(needsYou(chat) ? [element('small', { className: 'problem', textContent: errorMessage ?? 'It did not finish' })] : []));
  button.dataset.chat = chat.id;
  button.dataset.agent = by;
  button.dataset.state = active(chat.lastRun) ? 'working' : needsYou(chat) ? 'waiting' : 'done';
  button.addEventListener('click', guard(() => openChat(chat.id)));
  return element('li', {}, button);
}
const needsYou = ({ lastRun }) => ['failed', 'quota_exhausted'].includes(lastRun?.status);
let workCastKey = '';
function drawWork() {
  const waiting = chats.filter(needsYou);
  $('work-count').hidden = !waiting.length;
  $('work-count').replaceChildren(String(waiting.length), element('span', { className: 'unseen', textContent: waiting.length === 1 ? ' needs you' : ' need you' }));
  if ($('work').hidden) return;
  const week = Date.now() - 7 * 86_400_000;
  const at = ({ lastRun }) => lastRun.endedAt ?? lastRun.startedAt ?? Infinity;
  const working = chats.filter(({ lastRun }) => active(lastRun));
  const finished = chats.filter(({ lastRun }) => ['succeeded', 'stopped'].includes(lastRun?.status) && lastRun.endedAt > week);
  water?.aura(working[0]?.lastRun.agent ?? null);
  const parts = [
    working.length && `${working.length} working`,
    waiting.length && `${waiting.length} ${waiting.length === 1 ? 'needs' : 'need'} you`,
    finished.length && `${finished.length} finished this week`,
  ].filter(Boolean);
  $('work-summary').textContent = parts.length ? parts.join(' · ') : 'Calm water — nothing is running';
  if (figures === undefined) figures = createFigures();
  const busyAgents = new Set(working.map(({ lastRun }) => lastRun.agent));
  const castKey = ['claude', 'codex', 'gemini'].map((name) => `${name}:${busyAgents.has(name)}`).join(',');
  if (figures && castKey !== workCastKey) {
    workCastKey = castKey;
    $('work-cast').replaceChildren(...['claude', 'codex', 'gemini'].flatMap((name) => {
      const node = figures(figureOf(name), busyAgents.has(name));
      if (!node) return [];
      node.title = names[name];
      return [node];
    }));
  }
  const groups = Object.entries({
    Working: working,
    'Needs you': waiting,
    Finished: finished,
  }).filter(([, items]) => items.length);
  const focused = $('work').contains(document.activeElement) && document.activeElement.dataset.chat;
  $('work-groups').replaceChildren(...groups.map(([name, items]) => element('section', {}, element('h2', { textContent: name }),
    element('ul', {}, ...items.sort((a, b) => at(b) - at(a)).map(workNode)))));
  if (!groups.length) {
    const startBtn = element('button', { type: 'button', textContent: 'Start a new chat' });
    startBtn.addEventListener('click', guard(() => goHome()));
    $('work-groups').append(element('div', { className: 'work-empty' },
      element('p', { className: 'notice', textContent: 'Nothing is running' }), startBtn));
  }
  if (focused) $('work').querySelector(`[data-chat="${focused}"]`)?.focus();
}
async function goWork() {
  const request = ++loading;
  current = null;
  if (draft.project) Object.assign(draft, { project: null, folder: '' });
  history.replaceState(null, '', '#work');
  closePanel();
  closeFind();
  $('missing').hidden = true;
  showPage('work');
  $('work').scrollTop = 0;
  if (innerWidth <= 860) document.body.classList.remove('nav-open');
  ensureStream();
  await loadChats();
}
$('open-work').addEventListener('click', guard(goWork));

/* Library of files created by agents */

const libraryTypes = [['all', 'All'], ['pages', 'Pages'], ['documents', 'Documents'], ['images', 'Images'], ['data', 'Data'], ['other', 'Other']];
let libraryState = { q: '', type: 'all', page: 1, more: false, seen: new Set(), items: [] };
let libraryRequest = 0;
let librarySearchTimer = 0;

function drawLibraryTypes() {
  if (!$('library-types').childElementCount) {
    $('library-types').replaceChildren(...libraryTypes.map(([value, label]) => {
      const button = element('button', { type: 'button', textContent: label });
      button.dataset.type = value;
      button.addEventListener('click', guard(() => {
        if (libraryState.type === value) return;
        libraryState.type = value;
        drawLibraryTypes();
        return loadLibrary(true);
      }));
      return button;
    }));
  }
  for (const button of $('library-types').children) {
    button.setAttribute('aria-pressed', libraryState.type === button.dataset.type);
  }
}

function libraryRow(item) {
  const parts = item.path.split('/');
  const name = parts.pop();
  const dir = parts.join('/');
  const project = item.projectId ? projects.find(({ id }) => id === item.projectId)?.name : null;
  const meta = [item.chatTitle, project, names[item.agent] ?? item.agent].filter(Boolean).join(' · ');
  const info = element('span', { className: 'library-info' },
    element('strong', { textContent: name }),
    ...(dir ? [element('small', { className: 'library-dir', textContent: dir })] : []),
    element('small', { className: 'library-meta', textContent: meta }));
  const about = element('span', { className: 'about' },
    element('small', { textContent: whenOf(item.at) }),
    ...(item.missing ? [element('small', { className: 'library-missing', textContent: 'Moved or deleted' })] : []));
  const openBtn = element('button', { type: 'button', className: item.missing ? 'library-open missing' : 'library-open' }, info, about);
  openBtn.dataset.key = `${item.workspace}\0${item.path}`;
  openBtn.addEventListener('click', guard(async () => {
    await openChat(item.chatId);
    if (!item.missing && current?.chat.id === item.chatId) await openFile(item.path);
  }));
  const row = element('li', { className: 'library-row' }, openBtn);
  if (native && !item.missing) {
    const finder = element('button', { type: 'button', className: 'library-finder', textContent: 'Finder' });
    finder.addEventListener('click', guard(() => native.postMessage({ do: 'reveal', path: `${item.workspace}/${item.path}` })));
    row.append(finder);
  }
  return row;
}

async function refreshLibrary() {
  const request = ++libraryRequest;
  const pages = Math.max(1, libraryState.page);
  const seen = new Set();
  const items = [];
  let more = false;
  let loadedPages = pages;
  try {
    for (let page = 1; page <= pages; page++) {
      const data = await api('GET', `library?q=${encode(libraryState.q)}&type=${encode(libraryState.type)}&page=${page}`);
      if (request !== libraryRequest || $('library').hidden) return;
      for (const item of data.files) {
        const key = `${item.workspace}\0${item.path}`;
        if (seen.has(key)) continue;
        seen.add(key);
        items.push(item);
      }
      more = data.more;
      if (!more) { loadedPages = page; break; }
    }
    if (request !== libraryRequest || $('library').hidden) return;
    const top = $('library').scrollTop;
    const focused = $('library-list').contains(document.activeElement) && document.activeElement.dataset.key;
    libraryState.page = loadedPages;
    libraryState.seen = seen;
    libraryState.items = items;
    libraryState.more = more;
    $('library-list').replaceChildren(...items.map(libraryRow));
    $('library-more').hidden = !more;
    $('library-empty').hidden = items.length > 0;
    $('library-empty').textContent = libraryState.q || libraryState.type !== 'all'
      ? 'No files match this filter'
      : 'No files created by agents yet';
    $('library').scrollTop = top;
    if (focused) [...$('library-list').querySelectorAll('.library-open')].find((button) => button.dataset.key === focused)?.focus({ preventScroll: true });
  } finally {
    if (request === libraryRequest) $('library-more').disabled = false; // A load that this one replaced had turned it off.
  }
}

async function loadLibrary(reset = false) {
  const request = ++libraryRequest;
  const nextPage = reset ? 1 : libraryState.page + 1;
  if (reset) {
    libraryState.page = 1;
    libraryState.more = false;
    libraryState.seen = new Set();
    libraryState.items = [];
  }
  $('library-more').disabled = true;
  try {
    const { files, more } = await api('GET', `library?q=${encode(libraryState.q)}&type=${encode(libraryState.type)}&page=${nextPage}`);
    // Ignore stale responses when filters or search changed mid-flight.
    if (request !== libraryRequest || $('library').hidden) return;
    const added = [];
    for (const item of files) {
      const key = `${item.workspace}\0${item.path}`;
      if (libraryState.seen.has(key)) continue;
      libraryState.seen.add(key);
      libraryState.items.push(item);
      added.push(item);
    }
    if (reset) $('library-list').replaceChildren(...added.map(libraryRow));
    else $('library-list').append(...added.map(libraryRow));
    libraryState.page = nextPage;
    libraryState.more = more;
    $('library-more').hidden = !more;
    $('library-empty').hidden = libraryState.items.length > 0;
    $('library-empty').textContent = libraryState.q || libraryState.type !== 'all'
      ? 'No files match this filter'
      : 'No files created by agents yet';
  } finally {
    if (request === libraryRequest) $('library-more').disabled = false;
  }
}

async function goLibrary() {
  const request = ++loading;
  current = null;
  if (draft.project) Object.assign(draft, { project: null, folder: '' });
  history.replaceState(null, '', '#library');
  closePanel();
  closeFind();
  $('missing').hidden = true;
  showPage('library');
  $('library').scrollTop = 0;
  if (innerWidth <= 860) document.body.classList.remove('nav-open');
  drawLibraryTypes();
  ensureStream();
  await loadChats();
  if (request !== loading) return;
  await loadLibrary(true);
}
$('open-library').addEventListener('click', guard(goLibrary));
$('library-more').addEventListener('click', guard(() => loadLibrary(false)));
$('library-search').addEventListener('input', () => {
  libraryState.q = $('library-search').value;
  clearTimeout(librarySearchTimer);
  librarySearchTimer = setTimeout(guard(() => loadLibrary(true)), 160);
});
$('library-search').addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
  clearTimeout(librarySearchTimer);
  libraryState.q = $('library-search').value;
  guard(() => loadLibrary(true))();
});

let copyInfo = null;
let copyInfoChatId = null;
let copyChoices = {};

async function loadCopyInfo(chatId) {
  try {
    const info = await api('GET', `chats/${chatId}/copy`);
    if (current?.chat.id !== chatId) return;
    copyInfo = info;
    copyInfoChatId = chatId;
    drawCopyReview();
  } catch (error) {
    if (current?.chat.id !== chatId) return;
    copyInfo = { error: error.message };
    copyInfoChatId = chatId;
    drawCopyReview();
  }
}

async function openCopyDiff(chatId, path) {
  const result = await api('GET', `chats/${chatId}/copy-diff?path=${encode(path)}`).catch((error) => {
    if (error.code === 'not_found' || error.code === 'copy_missing') return { missing: error.message };
    throw error;
  });
  if (current?.chat.id !== chatId) return;
  const nodes = result.missing ? [element('p', { className: 'notice', textContent: result.missing })] : diffNodes(result);
  shown = { folder: path.split('/').slice(0, -1).join('/'), file: path, code: false, runId: null, view: 'changes', fileExists: false };
  showPanel(path.split('/').at(-1));
  $('panel-body').replaceChildren(...nodes);
  $('panel-body').scrollTop = 0;
}

function drawCopyReview() {
  const box = $('copy-review');
  if (!current || current.chat.role !== 'task') { box.hidden = true; return; }
  const { chat, runs } = current;
  const busy = runs.some(active);
  const show = Boolean(chat.copyStatus || chat.undoAvailable);
  box.hidden = !show;
  if (!show) return;
  if (chat.copyStatus === 'open' && !busy && copyInfoChatId !== chat.id) {
    void loadCopyInfo(chat.id);
  }
  const nodes = [];
  if (chat.copyStatus === 'copying') {
    nodes.push(element('p', { className: 'notice', textContent: 'Copying the project folder for this task…' }));
  } else if (chat.copyStatus === 'fallback') {
    nodes.push(element('p', { className: 'notice', textContent: chat.copyReason || 'Running in the real project folder.' }));
  } else if (chat.copyStatus === 'missing') {
    nodes.push(element('p', { className: 'notice', textContent: chat.copyReason || 'This task ran in a copy on another computer.' }));
    const clear = element('button', { type: 'button', className: 'quiet', textContent: 'Dismiss', disabled: readOnly || busy });
    clear.addEventListener('click', guard(async () => {
      await api('POST', `chats/${chat.id}/discard`, {});
      copyInfo = null; copyInfoChatId = null;
      await openChat(chat.id);
    }));
    nodes.push(element('div', { className: 'copy-actions' }, clear));
  } else if (chat.copyStatus === 'open' || chat.copyStatus === 'accepting') {
    nodes.push(element('h3', { textContent: 'Changes in this task copy' }));
    if (chat.copyReason) nodes.push(element('p', { className: 'notice', textContent: chat.copyReason }));
    if (busy) {
      nodes.push(element('p', { className: 'notice', textContent: 'Wait for this task to finish before accepting or discarding.' }));
    } else if (copyInfo?.error) {
      nodes.push(element('p', { className: 'notice', textContent: copyInfo.error }));
    } else if (copyInfo && copyInfoChatId === chat.id) {
      const groups = [
        ['Added', copyInfo.added ?? []],
        ['Changed', copyInfo.changed ?? []],
        ['Deleted', copyInfo.deleted ?? []],
      ];
      const total = groups.reduce((n, [, list]) => n + list.length, 0);
      if (total === 0) {
        nodes.push(element('p', { className: 'notice', textContent: 'No file changes in this copy.' }));
      } else {
        const list = element('ul', { className: 'copy-files' });
        for (const [label, items] of groups) {
          for (const path of items) {
            const btn = element('button', { type: 'button', className: 'copy-file-btn' },
              element('span', { className: `copy-tag ${label.toLowerCase()}`, textContent: label }),
              element('span', { textContent: path }));
            btn.addEventListener('click', guard(() => openCopyDiff(chat.id, path)));
            list.append(element('li', {}, btn));
          }
        }
        nodes.push(list);
      }
      if (copyInfo.skippedLarge?.length) {
        nodes.push(element('p', { className: 'notice', textContent: `Files over 50 MB can't be accepted: ${copyInfo.skippedLarge.join(', ')}` }));
      }
      if (copyInfo.packageNotice) {
        nodes.push(element('p', { className: 'notice', textContent: 'Package files changed. Install packages again in the project folder.' }));
      }
      const conflicts = copyInfo.conflicts ?? [];
      const acceptBtn = element('button', { type: 'button', textContent: 'Accept' });
      const refreshAccept = () => { acceptBtn.disabled = readOnly || busy || conflicts.some((c) => !copyChoices[c.path]); };
      if (conflicts.length) {
        nodes.push(element('p', { className: 'notice copy-warn', textContent: 'Some files changed in both the copy and the project folder. Choose a version for each file, or redo from the latest files.' }));
        const clist = element('ul', { className: 'copy-conflicts' });
        for (const c of conflicts) {
          const name = `conflict-${c.path}`;
          const keepCopy = element('input', { type: 'radio', name, value: 'copy', checked: copyChoices[c.path] === 'copy' });
          const keepReal = element('input', { type: 'radio', name, value: 'real', checked: copyChoices[c.path] === 'real' });
          keepCopy.addEventListener('change', () => { copyChoices[c.path] = 'copy'; refreshAccept(); });
          keepReal.addEventListener('change', () => { copyChoices[c.path] = 'real'; refreshAccept(); });
          clist.append(element('li', {},
            element('span', { className: 'conflict-path', textContent: `${c.path} (copy: ${c.copyChange}, project: ${c.realChange})` }),
            element('label', {}, keepCopy, ' Keep copy'),
            element('label', {}, keepReal, ' Keep project')));
        }
        nodes.push(clist);
      }
      refreshAccept();
      acceptBtn.addEventListener('click', guard(async () => {
        try {
          await api('POST', `chats/${chat.id}/accept`, { choices: copyChoices });
          copyInfo = null; copyInfoChatId = null; copyChoices = {};
          await openChat(chat.id);
        } catch (error) {
          if (error.code === 'merge_conflict') {
            await loadCopyInfo(chat.id);
            return;
          }
          throw error;
        }
      }));
      const discardBtn = element('button', { type: 'button', className: 'quiet', textContent: 'Discard copy', disabled: readOnly || busy });
      discardBtn.addEventListener('click', guard(async () => {
        if (!confirm('Discard unaccepted changes in this copy? The project folder will not be changed.')) return;
        await api('POST', `chats/${chat.id}/discard`, {});
        copyInfo = null; copyInfoChatId = null; copyChoices = {};
        await openChat(chat.id);
      }));
      const actions = [acceptBtn, discardBtn];
      if (conflicts.length) {
        const redoBtn = element('button', { type: 'button', className: 'quiet', textContent: 'Redo from latest files', disabled: readOnly || busy });
        redoBtn.addEventListener('click', guard(async () => {
          if (!confirm('Discard this copy and redo the task from the latest project files?')) return;
          await api('POST', `chats/${chat.id}/redo`, {});
          copyInfo = null; copyInfoChatId = null; copyChoices = {};
          await openChat(chat.id);
        }));
        actions.push(redoBtn);
      }
      nodes.push(element('div', { className: 'copy-actions' }, ...actions));
    } else {
      nodes.push(element('p', { className: 'notice', textContent: 'Loading copy changes…' }));
    }
  } else if (chat.copyStatus === 'accepted') {
    nodes.push(element('p', { className: 'notice', textContent: 'Changes accepted into the project folder.' }));
  } else if (chat.copyStatus === 'discarded') {
    nodes.push(element('p', { className: 'notice', textContent: chat.copyReason || 'Copy discarded.' }));
  }
  if (chat.undoAvailable) {
    const undoBtn = element('button', { type: 'button', className: 'quiet', textContent: 'Undo accept', disabled: readOnly || busy });
    undoBtn.addEventListener('click', guard(async () => {
      if (!confirm('Take these changes out of the project folder again? Files that have changed since then stop the undo.')) return;
      await api('POST', `chats/${chat.id}/undo-accept`, {});
      copyInfo = null; copyInfoChatId = null;
      await openChat(chat.id);
    }));
    nodes.push(element('div', { className: 'copy-actions' }, undoBtn));
  }
  box.replaceChildren(...nodes);
}

async function openChat(id) {
  const request = ++loading;
  const data = await api('GET', `chats/${id}`);
  if (request !== loading) return; // Another chat was opened meanwhile.
  const changed = current?.chat.id !== id;
  const grown = !changed && data.runs.length > current.runs.length;
  current = data;
  if (changed) {
    copyInfo = null;
    copyInfoChatId = null;
    copyChoices = {};
  } else if (data.chat.copyStatus === 'open' && !data.runs.some(active)) {
    copyInfoChatId = null;
  }
  if (location.hash !== `#${id}`) history.replaceState(null, '', `#${id}`);
  showPage('chat');
  if (changed) {
    picked = null;
    closePanel();
    closeFind();
    $('log').replaceChildren();
  }
  draw();
  if (changed) drawTuner();
  if (changed || grown) {
    $('log').scrollTop = $('log').scrollHeight;
    for (const turn of [...$('log').children].slice(changed ? -4 : -1)) turn.classList.add('arrive');
  }
  if (innerWidth <= 860) document.body.classList.remove('nav-open');
  lastEvent = Math.max(lastEvent, data.latestEventId ?? 0);
  ensureStream(data.latestEventId);
  await loadChats();
}

/** Keeps a single page-level EventSource connection to /api/events and dispatches events to the open view. */
function ensureStream(after = null) {
  if (document.hidden) return;
  if (stream && stream.readyState !== EventSource.CLOSED) return;
  const cursor = lastEvent || after;
  stream = new EventSource(cursor ? `/api/events?after=${cursor}` : '/api/events');
  stream.onmessage = guard(async ({ data }) => {
    const event = JSON.parse(data);
    if (event.id) lastEvent = Math.max(lastEvent, event.id);
    if (event.type === 'agents') {
      applyAgentUpdate(event.payload);
      return;
    }
    if (event.chatId !== current?.chat.id) {
      if (event.type === 'status') {
        await loadChats();
        if (current?.chat.role === 'coordinator') await openChat(current.chat.id);
        if (!$('library').hidden && !['queued', 'running'].includes(event.payload.status)) guardQuietly(refreshLibrary)();
      }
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
      $('live').textContent = { queued: 'Waiting in line', running: 'The agent started' }[status] ?? 'The agent has stopped';
      if (!['queued', 'running'].includes(status)) {
        guard(showQuota)();
        if (!$('panel').hidden) guardQuietly(refreshPanel)();
      }
      return openChat(event.chatId);
    }
    if (current.events.some((known) => known.id === event.id)) return;
    if (event.type === 'text' && !isSide(current.runs.find(({ id }) => id === event.runId))) current.live = '';
    current.events.push(event);
    draw();
  });
  // The browser reconnects by itself, except when the server refuses the session.
  stream.onerror = guard(async () => { if (stream?.readyState === EventSource.CLOSED) await loadChats(); });
}
function closeStream() {
  stream?.close();
  stream = null;
}

/* The files of the chat */

const encode = (path) => encodeURIComponent(path);
let shown = { folder: '', file: null, code: false, runId: null, view: 'file', fileExists: true, tasks: false };

function closePanel() {
  stopPicking(true);
  cancelPreview();
  previewFrame = null;
  $('panel').hidden = true;
  $('toggle-files').setAttribute('aria-expanded', 'false');
  $('toggle-tasks').setAttribute('aria-expanded', 'false');
  shown = { folder: '', file: null, code: false, runId: null, view: 'file', fileExists: true, tasks: false };
}
function showPanel(title) {
  $('panel').hidden = false;
  $('toggle-files').setAttribute('aria-expanded', String(!shown.tasks));
  $('toggle-tasks').setAttribute('aria-expanded', String(shown.tasks));
  $('panel-title').textContent = title;
  $('panel-title').title = title;
  $('panel-back').hidden = shown.tasks || (!shown.folder && shown.file === null);
  $('panel-view').hidden = shown.tasks || !shown.runId;
  $('panel-changes').setAttribute('aria-pressed', shown.view === 'changes');
  $('panel-file').setAttribute('aria-pressed', shown.view === 'file');
  $('panel-file').disabled = !shown.fileExists;
  $('panel-reveal').hidden = shown.tasks || !native || (shown.view === 'changes' && !shown.fileExists);
  const htmlPreview = !shown.tasks && shown.view !== 'changes' && !shown.code && native && shown.file !== null && /\.html?$/i.test(shown.file);
  $('panel-pick').hidden = !htmlPreview;
  if (!htmlPreview) stopPicking(false);
  $('panel-code').hidden = shown.tasks || shown.view === 'changes' || shown.file === null || !/\.(md|html?)$/i.test(shown.file) || !canPreview(shown.file);
  $('panel-code').setAttribute('aria-pressed', shown.code);
}

const taskGroupOrder = [
  ['waiting', 'Waiting on you'],
  ['ready', 'Ready for review'],
  ['working', 'Working'],
  ['queued', 'Queued'],
  ['closed', 'Closed'],
];
function drawTasksPanel() {
  shown = { folder: '', file: null, code: false, runId: null, view: 'file', fileExists: true, tasks: true };
  showPanel('Project tasks');
  const tasks = current?.tasks ?? [];
  const sections = taskGroupOrder.flatMap(([key, label]) => {
    const items = tasks.filter((task) => task.group === key);
    if (!items.length) return [];
    return [element('section', { className: 'task-group' },
      element('h3', { textContent: `${label} (${items.length})` }),
      element('ul', { className: 'task-list' }, ...items.map((task) => {
        const copyLabel = task.copyStatus === 'open' ? 'In copy'
          : task.copyStatus === 'copying' ? 'Copying…'
          : task.copyStatus === 'accepting' ? 'Accepting…'
          : task.copyStatus === 'fallback' ? 'Real folder'
          : task.copyStatus === 'missing' ? 'Copy missing'
          : task.copyStatus === 'accepted' ? 'Accepted'
          : task.copyStatus === 'discarded' ? 'Discarded' : '';
        const waitingText = task.waitingFor?.length ? `Waiting for ${task.waitingFor.map((w) => w.title).join(', ')}` : '';
        const meta = [
          task.lastRun && (names[task.lastRun.agent] ?? task.lastRun.agent),
          copyLabel,
          task.filesChanged ? `${task.filesChanged} ${task.filesChanged === 1 ? 'file' : 'files'}` : '',
          task.queuedCount ? `${task.queuedCount} queued` : '',
        ].filter(Boolean).join(' · ');
        const open = element('button', { type: 'button', className: 'task-open' },
          element('span', { textContent: task.title }),
          element('small', { textContent: meta }),
          ...(waitingText ? [element('small', { className: 'task-wait', textContent: waitingText })] : []),
          ...(task.copyReason ? [element('small', { className: 'task-reason', textContent: task.copyReason })] : []));
        open.addEventListener('click', guard(() => openChat(task.id)));
        const toggle = element('button', { type: 'button', className: 'quiet', textContent: task.closedAt ? 'Reopen' : 'Close', disabled: readOnly });
        toggle.addEventListener('click', guard(async () => {
          const coordId = current.chat.id;
          await api('PATCH', `chats/${task.id}`, { closed: !task.closedAt });
          if (current?.chat.id === coordId) await openChat(coordId);
        }));
        return element('li', {}, open, toggle);
      })))];
  });
  $('panel-body').replaceChildren(...(sections.length ? sections : [element('p', { className: 'notice', textContent: 'No sub-tasks yet' })]));
}

async function openFolder(folder) {
  cancelPreview();
  const { id, workspace } = current.chat;
  const { entries, more } = await api('GET', `chats/${id}/files?path=${encode(folder)}`);
  if (current?.chat.id !== id) return;
  shown = { folder, file: null, code: false, runId: null, view: 'file', fileExists: true };
  showPanel(folder.split('/').at(-1) || (ownFolder(workspace) ? 'Files of this chat' : workspace.split('/').at(-1)));
  $('panel-body').replaceChildren(element('ul', { className: 'entries' }, ...entries.map((entry) => {
    const path = folder ? `${folder}/${entry.name}` : entry.name;
    const size = entry.size === null ? '' : entry.size < 1024 ? `${entry.size} B` : entry.size < 1_048_576 ? `${Math.round(entry.size / 1024)} KB` : `${(entry.size / 1_048_576).toFixed(1)} MB`;
    const button = element('button', { type: 'button', className: entry.folder ? 'folder' : '' }, element('span', { textContent: entry.name }), element('small', { textContent: size }));
    button.addEventListener('click', guard(() => (entry.folder ? openFolder(path) : openFile(path))));
    return element('li', {}, button);
  })));
  if (!entries.length) $('panel-body').append(element('p', { className: 'notice', textContent: 'This folder is empty' }));
  if (more) $('panel-body').append(element('p', { className: 'notice', textContent: `${more} more. Open the folder in Finder to see them.` }));
}

async function openFile(path, code = false, runId = null) {
  cancelPreview();
  const { id } = current.chat;
  const url = `chats/${id}/file?path=${encode(path)}`;
  let nodes;
  previewFrame = null;
  stopPicking(false);
  if (/\.(png|jpe?g|gif|webp)$/i.test(path)) nodes = [element('img', { src: `/api/${url}`, alt: path })];
  else if (!code && native && /\.html?$/i.test(path)) {
    const frame = element('iframe', { title: `Preview of ${path}` });
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.src = `/api/chats/${id}/preview?path=${encode(path)}`;
    previewFrame = frame;
    nodes = [frame];
  } else if (/\.pdf$/i.test(path)) {
    if (!native) {
      nodes = [element('p', { className: 'notice', textContent: "This kind of file can't be shown here. Open it in Finder." })];
    } else {
      const previewUrl = `/api/chats/${id}/preview?path=${encode(path)}&v=${Date.now()}`;
      const head = await fetch(previewUrl, { method: 'HEAD' });
      if (head.ok) {
        // WebKit refuses to render PDFs in a sandboxed iframe; CSP default-src 'none' and app/main.swift link blocking protect it.
        const frame = element('iframe', { title: `Preview of ${path}`, src: previewUrl });
        nodes = [frame];
      } else if (head.status === 413) {
        nodes = [element('p', { className: 'notice', textContent: 'This file is too large to show here. Open it in Finder' })];
      } else if (head.status === 415) {
        nodes = [element('p', { className: 'notice', textContent: "This kind of file can't be shown here. Open it in Finder." })];
      } else {
        throw new Error("This file can't be opened. It may have been moved or deleted");
      }
    }
  } else if (/\.(docx|xlsx|pptx)$/i.test(path)) {
    if (!native) {
      nodes = [element('p', { className: 'notice', textContent: "This kind of file can't be shown here. Open it in Finder." })];
    } else {
      shown = { folder: path.split('/').slice(0, -1).join('/'), file: path, code, runId, view: 'file', fileExists: true };
      showPanel(path.split('/').at(-1));
      $('panel-body').replaceChildren(element('p', { className: 'notice', textContent: 'Preparing a preview' }));
      const controller = new AbortController();
      previewAbort = controller;
      const previewUrl = `/api/chats/${id}/preview?path=${encode(path)}&v=${Date.now()}`;
      let head;
      try {
        head = await fetch(previewUrl, { method: 'HEAD', signal: controller.signal });
      } catch (error) {
        if (controller.signal.aborted) return;
        throw error;
      } finally {
        if (previewAbort === controller) previewAbort = null;
      }
      if (current?.chat.id !== id || shown.file !== path) return;
      if (head.ok) {
        const frame = element('iframe', { title: `Preview of ${path}`, src: previewUrl });
        frame.setAttribute('sandbox', '');
        nodes = [
          element('p', { className: 'notice', textContent: 'This is a preview. Open the file in Finder to see it exactly.' }),
          frame,
        ];
      } else if (head.status === 413) {
        nodes = [element('p', { className: 'notice', textContent: 'This file is too large to show here. Open it in Finder' })];
      } else {
        nodes = [element('p', { className: 'notice', textContent: "This kind of file can't be shown here. Open it in Finder." })];
      }
    }
  } else {
    const { text } = await api('GET', url);
    if (text === null) nodes = [element('p', { className: 'notice', textContent: "This kind of file can't be shown here. Open it in Finder." })];
    else if (!code && /\.md$/i.test(path)) nodes = [element('div', { className: 'paper' }, ...textNodes(text))];
    else nodes = [element('div', { className: 'code' }, element('header', {}, element('span', { textContent: `${text.split('\n').length} lines` }), copyButton(() => text)), element('pre', { textContent: text, tabIndex: 0 }))];
  }
  if (current?.chat.id !== id) return;
  shown = { folder: path.split('/').slice(0, -1).join('/'), file: path, code, runId, view: 'file', fileExists: true };
  showPanel(path.split('/').at(-1));
  $('panel-body').replaceChildren(...nodes);
  $('panel-body').scrollTop = 0;
}

async function fileExistsNow(chatId, path) {
  const parts = path.split('/');
  const name = parts.pop();
  try {
    const { entries, more } = await api('GET', `chats/${chatId}/files?path=${encode(parts.join('/'))}`);
    return more > 0 || entries.some((entry) => !entry.folder && entry.name === name);
  } catch {
    return false;
  }
}

function diffNodes({ kind, lines, more }) {
  if (kind === 'binary') return [element('p', { className: 'notice', textContent: "This kind of file can't be compared" })];
  if (kind === 'large') return [element('p', { className: 'notice', textContent: 'This file is too large to compare here' })];
  if (kind === 'mode') return [element('p', { className: 'notice', textContent: "Only the file's permissions changed" })];
  if (!lines.length) return [element('p', { className: 'notice', textContent: 'No line changes' })];
  const block = element('div', { className: 'diff', role: 'region', ariaLabel: 'Changed lines', tabIndex: 0 }, ...lines.map((line) => {
    if (line.type === 'gap') return element('div', { className: 'diff-gap', textContent: line.text });
    const mark = line.type === 'add' ? '+' : line.type === 'delete' ? '-' : ' ';
    return element('div', { className: `diff-line ${line.type}` },
      element('span', { className: 'diff-num', textContent: line.old === null ? '' : String(line.old) }),
      element('span', { className: 'diff-num', textContent: line.new === null ? '' : String(line.new) }),
      element('span', { className: 'diff-mark', textContent: mark }),
      element('code', { className: 'diff-text', textContent: line.text }));
  }));
  return more ? [block, element('p', { className: 'notice diff-more', textContent: `${more.toLocaleString('en')} more ${more === 1 ? 'line' : 'lines'} not shown` })] : [block];
}

async function openDiff(runId, path) {
  const { id } = current.chat;
  const [result, fileExists] = await Promise.all([
    api('GET', `runs/${runId}/diff?path=${encode(path)}`).catch((error) => {
      if (error.code === 'not_found') return { missing: error.message };
      throw error;
    }),
    fileExistsNow(id, path),
  ]);
  if (current?.chat.id !== id) return;
  const nodes = result.missing ? [element('p', { className: 'notice', textContent: result.missing })] : diffNodes(result);
  shown = { folder: path.split('/').slice(0, -1).join('/'), file: path, code: false, runId, view: 'changes', fileExists };
  showPanel(path.split('/').at(-1));
  $('panel-body').replaceChildren(...nodes);
  $('panel-body').scrollTop = 0;
}

const refreshPanel = async () => (
  shown.tasks ? drawTasksPanel()
    : shown.file === null ? openFolder(shown.folder)
    : shown.view === 'changes' && shown.runId ? openDiff(shown.runId, shown.file)
    : openFile(shown.file, shown.code, shown.runId)
);
$('stop-project').addEventListener('click', guard(async () => {
  if (!current?.chat.projectId) return;
  $('stop-project').disabled = true;
  await api('POST', `projects/${current.chat.projectId}/stop`);
  await openChat(current.chat.id);
}));
$('toggle-tasks').addEventListener('click', guard(async () => {
  if (!current || current.chat.role !== 'coordinator') return;
  if ($('panel').hidden || !shown.tasks) drawTasksPanel();
  else closePanel();
}));
$('toggle-files').addEventListener('click', guard(async () => {
  if (!current) return;
  if ($('panel').hidden || shown.tasks) await openFolder('');
  else closePanel();
}));
$('panel-close').addEventListener('click', closePanel);
$('panel-back').addEventListener('click', guard(() => openFolder(shown.file === null ? shown.folder.split('/').slice(0, -1).join('/') : shown.folder)));
$('panel-changes').addEventListener('click', guard(() => shown.runId && shown.file && openDiff(shown.runId, shown.file)));
$('panel-file').addEventListener('click', guard(() => shown.file && openFile(shown.file, false, shown.runId)));
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && picking && !event.defaultPrevented) { event.preventDefault(); stopPicking(); }
});
$('panel-pick').addEventListener('click', () => {
  if (!previewFrame?.contentWindow) return;
  if (picking) return stopPicking(true);
  picking = true;
  $('panel-pick').setAttribute('aria-pressed', 'true');
  previewFrame.contentWindow.postMessage({ type: 'protheon-pick', active: true }, '*');
  clearTimeout(pickTimer);
  pickTimer = setTimeout(() => {
    if (!picking) return;
    stopPicking(false);
    showProblem("This page doesn't allow picking");
  }, 1000);
});
$('panel-code').addEventListener('click', guard(() => openFile(shown.file, !shown.code, shown.runId)));
$('panel-reveal').addEventListener('click', guard(() => native.postMessage({ do: 'reveal', path: [current.chat.workspace, shown.file ?? shown.folder].filter(Boolean).join('/') })));

/* Folders and names */

/** Finder and Terminal often add quotes around a copied path. */
const readPath = (id) => $(id).value.trim().replace(/^(['"])(.*)\1$/, '$2');

let saveDialog = null;
function ask(heading, field, value, save) {
  saveDialog = save;
  $('dialog-title').textContent = heading;
  $('title-field').hidden = field !== 'title';
  $('workspace-field').hidden = field !== 'workspace';
  $('project-field').hidden = field !== 'project';
  const input = $(`chat-${field}`);
  input.value = value;
  $('dialog-problem').textContent = '';
  $('chat-dialog').showModal();
  if (field === 'project') input.focus();
  else input.select();
}
$('dialog-cancel').addEventListener('click', () => $('chat-dialog').close());
$('chat-dialog').addEventListener('submit', async (event) => {
  event.preventDefault();
  const submit = $('chat-dialog').querySelector('[type=submit]');
  submit.disabled = true;
  try {
    await saveDialog(!$('title-field').hidden ? $('chat-title').value : !$('project-field').hidden ? $('chat-project').value : readPath('chat-workspace'));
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
  if (!native) return ask('Choose a folder', 'workspace', current ? '' : draft.folder, setFolder);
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
if (native) {
  const interactive = 'button, a, input, select, textarea, details, summary, [role=button]';
  $('bar').addEventListener('mousedown', (event) => {
    if (event.button !== 0 || event.detail > 2 || event.target.closest(interactive)) return;
    void native.postMessage({ do: event.detail === 2 ? 'zoom' : 'drag' }).catch(() => {});
  });
}
/** Protheon.app sends these: "open folder" or a folder dropped on its Dock icon, and a click on a notification. */
window.addEventListener('samut-folder', guard(async ({ detail }) => {
  if (readOnly || document.querySelector('dialog[open]')) return;
  if (current || draft.project || !$('work').hidden || !$('library').hidden) await goHome();
  await setFolder(detail);
  $('text').focus();
}));
window.addEventListener('samut-chat', guard(({ detail }) => openChat(detail)));

$('new-chat').addEventListener('click', guard(() => goHome()));
$('move').addEventListener('click', () => {
  const { id, projectId } = current.chat;
  $('chat-project').replaceChildren(new Option('No project', ''), ...projects.map((project) => new Option(project.name, project.id)));
  ask('Move to a project', 'project', projectId ?? '', async (value) => {
    await api('PATCH', `chats/${id}`, { projectId: value || null });
    await openChat(id);
  });
});

let editing = null; // The project in the dialog. Null for a new one.
let links = []; // Of the project in the dialog: { path, missing, work }. The one with `work` is its folder, not a link.
let cloning = null; // The ID of the repository copy that the dialog waits for.
let wake = () => {}; // Ends the pause between two questions about it.
const repository = () => $('project-repository').value.trim();
function drawLinks() {
  $('project-links').replaceChildren(...links.map((link) => {
    // The agents work in one folder, and the copy of a repository is that folder.
    const work = element('input', { type: 'checkbox', checked: Boolean(link.work && !repository()), disabled: Boolean(repository()), ariaLabel: `Agents work here: ${link.path}` });
    work.addEventListener('change', () => {
      for (const other of links) other.work = other === link && work.checked;
      for (const box of $('project-links').querySelectorAll('input')) if (box !== work) box.checked = false;
    });
    const remove = element('button', { type: 'button', textContent: '×', ariaLabel: `Remove ${link.path}` });
    remove.addEventListener('click', () => {
      links = links.filter((other) => other !== link);
      drawLinks();
      $('project-link').focus();
    });
    return element('li', {}, element('span', {}, link.path, ...(link.missing ? [element('small', { textContent: 'Not found. It may have been moved or renamed' })] : [])), element('label', { className: 'check' }, work, 'Agents work here'), remove);
  }));
}
function addLink(path = readPath('project-link')) {
  if (path && !links.some((link) => link.path === path)) links.push({ path });
  $('project-link').value = '';
  drawLinks();
}
$('project-repository').addEventListener('input', drawLinks);
$('add-link').addEventListener('click', () => addLink());
$('project-link').addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
  event.preventDefault(); // Or it would save the project.
  addLink();
});
$('pick-link').hidden = !native;
$('pick-link').addEventListener('click', async () => {
  try {
    const path = await native.postMessage({ do: 'pickLink' });
    if (path) addLink(path);
  } catch { // Protheon.app from before this button existed.
    $('project-problem').textContent = 'Install Protheon.app again to choose here, or paste the full path';
  }
});
/** Waits for the copy of a repository. Null when the dialog was closed meanwhile. */
async function cloned(id) {
  cloning = id;
  $('project-cancel').disabled = false;
  $('project-busy').textContent = 'Copying the repository. A large one can take minutes.';
  try {
    while (cloning === id) {
      const { state, message, project } = await api('GET', `clones/${id}`);
      if (state === 'failed') throw new Error(message);
      if (state === 'done') return project;
      await new Promise((resolve) => { wake = resolve; setTimeout(resolve, 700); });
    }
    return null;
  } finally {
    if (cloning === id) cloning = null;
    $('project-busy').textContent = '';
  }
}
$('project-dialog').addEventListener('close', guard(async () => {
  const id = cloning;
  cloning = null;
  wake();
  if (id) await api('DELETE', `clones/${id}`);
}));
function editProject(project) {
  editing = project;
  $('project-title').textContent = project ? 'Edit project' : 'New project';
  $('project-name').value = project?.name ?? '';
  $('project-instructions').value = project?.instructions ?? '';
  $('project-memory').value = project?.memory ?? '';
  $('repository-field').hidden = Boolean(project);
  $('project-repository').value = '';
  $('project-link').value = '';
  links = (project?.links ?? []).filter(({ path }) => path !== project.workspace);
  if (project && !ownFolder(project.workspace)) links.unshift({ path: project.workspace, work: true });
  drawLinks();
  $('project-agent').value = project?.agent ?? '';
  $('project-autostart').checked = project ? project.autoStart !== false : true;
  $('project-max-parallel').value = String(project?.maxParallel ?? 2);
  $('project-delete').hidden = !project;
  $('project-problem').textContent = '';
  $('project-dialog').showModal();
}
async function changeProject(action) {
  const buttons = $('project-dialog').querySelectorAll('.actions button');
  buttons.forEach((button) => { button.disabled = true; });
  try {
    await action();
    $('project-dialog').close();
  } catch (error) {
    $('project-problem').textContent = error.message;
  } finally {
    buttons.forEach((button) => { button.disabled = false; });
  }
}
$('project-cancel').addEventListener('click', () => $('project-dialog').close());
$('project-dialog').addEventListener('submit', (event) => {
  event.preventDefault();
  void changeProject(async () => {
    addLink(); // One that was typed but not added yet.
    const folder = repository() ? undefined : links.find(({ work }) => work);
    const saved = await api(editing ? 'PATCH' : 'POST', editing ? `projects/${editing.id}` : 'projects', {
      name: $('project-name').value, instructions: $('project-instructions').value, memory: $('project-memory').value, agent: $('project-agent').value,
      autoStart: $('project-autostart').checked,
      maxParallel: Number($('project-max-parallel').value),
      // A folder that Protheon made stays the project's when no other is chosen.
      workspace: folder?.path ?? (editing && ownFolder(editing.workspace) ? undefined : ''),
      repository: editing ? undefined : repository(), links: links.filter((link) => link !== folder).map(({ path }) => path),
    });
    const project = saved.project ?? await cloned(saved.cloneId);
    if (!project) return;
    if (!editing || (!current && draft.project === project.id)) return goHome(project);
    await loadChats();
    draw();
  });
});
$('project-delete').addEventListener('click', () => {
  if (!confirm(`Delete the project “${editing.name}” and its instructions? Its chats and the files in its folder stay.`)) return;
  void changeProject(async () => {
    try {
      await api('DELETE', `projects/${editing.id}`);
    } catch (error) {
      if (error.code !== 'unaccepted_work') throw error;
      if (!confirm(`${error.message}\n\nDelete project anyway?`)) return;
      await api('DELETE', `projects/${editing.id}?force=1`);
    }
    if (current) await openChat(current.chat.id);
    else await goHome();
  });
});
$('rename').addEventListener('click', () => {
  const { id, title } = current.chat;
  ask('Rename chat', 'title', title, async (value) => {
    await api('PATCH', `chats/${id}`, { title: value });
    await openChat(id);
  });
});
$('branch').addEventListener('click', guard(() => branch()));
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
async function deleteChat({ id, title, projectId }) {
  if (!confirm(`Delete “${title}” and its whole history? The files in its folder stay.`)) return;
  try {
    await api('DELETE', `chats/${id}`);
  } catch (error) {
    if (error.code !== 'unaccepted_work') throw error;
    if (!confirm(`${error.message}\n\nDelete chat and discard its copy?`)) return;
    await api('DELETE', `chats/${id}?force=1`);
  }
  if (current?.chat.id === id) await goHome(projectOf({ projectId }));
  else {
    await loadChats();
    if (!$('library').hidden) await refreshLibrary();
  }
}
$('delete').addEventListener('click', guard(() => deleteChat(current.chat)));
$('export-md').addEventListener('click', () => {
  if (!current) return;
  const link = element('a', { href: `/api/chats/${current.chat.id}/export`, download: '' });
  document.body.append(link);
  link.click();
  link.remove();
});
document.addEventListener('keydown', (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'p' && $('desk').dataset.page !== 'chat') {
    event.preventDefault();
  }
});
$('menu').addEventListener('click', (event) => { if (event.target.closest('button')) $('menu').open = false; });
document.addEventListener('pointerdown', (event) => { if (!$('menu').contains(event.target)) $('menu').open = false; });

/* Writing */

function fit(area = $('text')) {
  area.style.height = 'auto';
  area.style.height = `${area.scrollHeight}px`;
}
$('text').addEventListener('input', () => {
  fit();
  drawComposer();
  suggest();
  if (!current) water?.nudge();
});

/* The list over the message box: "/" at the start of a message lists skills, and "@" lists files */

let skills = null; // Read again each time the list opens, because Claude Code may have downloaded new ones.
let folders = new Map(); // What was read since the list opened, by path.
let entered = ''; // The folder chosen in the list, with its "/".
let caret = -1; // Where the list of files belongs. -1 while it is closed.
/** The message can still be sent when a list can't be read. */
const suggest = () => (/^\/\S*$/.test($('text').value) ? showSkills() : showFiles()).catch(closeList);
const listed = () => [...$('skills').querySelectorAll('[role=option]')];
function closeList() {
  skills = null;
  folders = new Map();
  entered = '';
  caret = -1;
  $('skills').hidden = true;
  $('text').removeAttribute('aria-activedescendant');
}
function markOption(option) {
  for (const other of listed()) other.ariaSelected = String(other === option);
  $('text').setAttribute('aria-activedescendant', option.id);
  option.scrollIntoView({ block: 'nearest' });
}
function pickSkill(name) {
  $('text').value = `/${name} `;
  closeList();
  $('text').focus();
  fit();
  drawComposer();
}
async function showSkills() {
  const typed = () => /^\/(\S*)$/.exec($('text').value)?.[1].toLowerCase();
  if (typed() === undefined) return closeList();
  caret = -1;
  skills ??= api('GET', 'skills');
  const { skills: all } = await skills;
  if (caret >= 0) return; // The message has become one with a file.
  const word = typed(); // It may have changed while the list was on its way.
  if (word === undefined || document.activeElement !== $('text')) return closeList();
  fillList('Skills', matching(all, word).map(({ name, description }) => ({ label: `/${name}`, about: description, pick: () => pickSkill(name) })),
    all.length ? '' : 'No skills on this computer yet. Run claude in Terminal once while signed in, and it downloads the ones in your Claude account');
}
function fillList(name, options, notice) {
  $('skills').ariaLabel = name;
  $('skills').replaceChildren(...options.map(({ label, about, pick }, index) => {
    const option = element('li', { id: `skill-${index}`, role: 'option' }, element('b', { textContent: label }), ...(about ? [element('small', { textContent: about })] : []));
    option.addEventListener('pointerdown', (event) => event.preventDefault()); // The message keeps the focus.
    option.addEventListener('pointermove', () => { if (option.ariaSelected !== 'true') markOption(option); });
    option.addEventListener('click', pick);
    return option;
  }));
  if (notice) $('skills').append(element('li', { className: 'notice', textContent: notice }));
  $('skills').hidden = !$('skills').children.length;
  if (options.length) markOption(listed()[0]);
  else $('text').removeAttribute('aria-activedescendant');
}
async function showFiles() {
  const word = fileWord($('text').value, $('text').selectionStart, entered);
  if (!word) return closeList();
  const now = caret = $('text').selectionStart;
  const { folder, name } = word;
  if (!current) return fillList('Files', [], 'Files can be chosen after the first message');
  if (!folders.has(folder)) folders.set(folder, api('GET', `chats/${current.chat.id}/files?path=${encode(folder)}`));
  const reading = folders.get(folder);
  const answer = await reading.catch(() => null); // The folder may be gone.
  if (caret !== now || folders.get(folder) !== reading) return; // The list was closed, or more was typed meanwhile.
  if (!answer) return closeList();
  const { entries, more } = answer;
  const found = matching(entries, name);
  fillList('Files', found.map((entry) => ({ label: entry.name + (entry.folder ? '/' : ''), pick: () => { if (caret === now) pickFile(word, folder ? `${folder}/${entry.name}` : entry.name, entry.folder); } })), // Not while another folder is on its way.
    [!entries.length ? 'This folder is empty' : !found.length && 'No file has that name', more && `${more} more in this folder are not listed`].filter(Boolean).join('. '));
}
function pickFile({ start, end }, path, isFolder) {
  const box = $('text');
  if (isFolder) entered = `${path}/`;
  else if (box.value[end] === ' ') end++; // Or there would be two spaces.
  box.setRangeText(isFolder ? `@${path}/` : `${quoted(path)} `, start, end, 'end');
  if (isFolder) suggest();
  else closeList();
  fit();
  drawComposer();
}
/** The list follows the caret, but typing alone opens it. */
document.addEventListener('selectionchange', () => { if (caret >= 0 && document.activeElement === $('text') && $('text').selectionStart !== caret) suggest(); });
$('text').addEventListener('blur', closeList);

/** The first line of the message, cut where a character ends. */
function titleFrom(text) {
  const line = text.trim().split('\n')[0].replace(/^[#>*\-\s]+/, '').trim() || 'New chat';
  const letters = [...new Intl.Segmenter('th').segment(line)].map(({ segment }) => segment);
  return letters.length > 60 ? `${letters.slice(0, 60).join('').slice(0, 199).trimEnd()}…` : line.slice(0, 200);
}

const SKIP_FOLDER_PARTS = new Set(['node_modules', '__pycache__']); // As in src/folder-path.ts.
const skippedPart = (name) => !name || name.startsWith('.') || SKIP_FOLDER_PARTS.has(name.toLowerCase());
const upload = (id, file) => (file._folder
  ? api('POST', `chats/${id}/folders`, new Blob([`${JSON.stringify({ name: file.name, files: file._entries.map(({ path, file: f }) => ({ path, size: f.size })) })}\n`, ...file._entries.map(({ file: f }) => f)]))
  : api('POST', `chats/${id}/attachments`, file, { 'X-File-Name': encodeURIComponent(file.name) }));
function checkFolderEntries(name, entries) {
  if (!entries.length) throw new Error(`Folder “${name}” has no files to attach`);
  if (entries.length > 500) throw new Error('A folder can have up to 500 files');
  let total = 0;
  for (const { path, file } of entries) {
    if (path.split('/').length > 20) throw new Error('This folder is more than 20 levels deep');
    if (new TextEncoder().encode(path).length > 1000) throw new Error('A file path in this folder is longer than 1,000 bytes');
    if (file.size > 25 * 1024 * 1024) throw new Error(`${path} is larger than 25 MB`);
    total += file.size;
    if (total > 100 * 1024 * 1024) throw new Error('This folder is larger than 100 MB');
  }
}
function checkFiles(files, already) {
  if (already + files.length > 10) throw new Error('A message can have up to 10 files');
  for (const file of files) {
    if (file._folder) checkFolderEntries(file.name, file._entries);
    else if (file.size > 25 * 1024 * 1024) throw new Error(`${file.name} is larger than 25 MB`);
  }
}
async function readAllEntries(reader) {
  const all = [];
  for (;;) {
    const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    if (!batch.length) return all;
    all.push(...batch);
  }
}
async function collectFolderEntry(rootEntry) {
  const entries = [];
  let skipped = 0;
  async function walk(entry, prefix) {
    const children = await readAllEntries(entry.createReader());
    for (const child of children) {
      if (skippedPart(child.name)) { skipped++; continue; }
      const path = prefix ? `${prefix}/${child.name}` : child.name;
      if (child.isDirectory) await walk(child, path);
      else if (child.isFile) {
        const file = await new Promise((resolve, reject) => child.file(resolve, reject));
        entries.push({ path, file });
      }
    }
  }
  await walk(rootEntry, '');
  return { _folder: true, name: rootEntry.name, files: entries.length, _entries: entries, skipped };
}

  $('composer').addEventListener('submit', guard(async (event) => {
  event.preventDefault();
  const text = $('text').value;
  if (!text.trim() || sending || $('send').disabled) return;
  water?.nudge(true);
  if (!agents.some((item) => item.name === agent && item.available)) throw new Error('No agent is ready yet. The bottom of the sidebar says what to do');
  const choice = { agent, ...chosen[agent] };
  closeList();
  sending = true;
  drawComposer();
  let id = current?.chat.id;
  const from = id ?? null;
  try {
    let attachmentIds;
    if (id) attachmentIds = current.attachments.filter((file) => !file.runId && !file.queuedId).map((file) => file.id);
    else {
      const { chat } = await api('POST', 'chats', { title: titleFrom(text), workspace: draft.folder, projectId: draft.project });
      id = chat.id;
      const { files, network } = draft;
      draft = { project: null, folder: '', network: false, files: [] };
      if (network) await api('PATCH', `chats/${id}`, { network });
      attachmentIds = [];
      for (const file of files) attachmentIds.push((await upload(id, file)).attachment.id);
    }
    const fullText = picked ? formatPickedMessage(text, picked.file, picked.data) : text;
    await api('POST', `chats/${id}/messages`, { ...choice, text: fullText, attachmentIds, queue: true });
    picked = null;
    drawPicked();
    if ($('text').value === text) $('text').value = '';
    fit();
  } finally {
    sending = false;
    if (id && (current?.chat.id ?? null) === from) await openChat(id);
    else drawComposer();
  }
}));

$('aside').addEventListener('click', guard(async () => {
  const text = $('text').value;
  const { id } = current.chat;
  closeList();
  sending = true;
  drawComposer();
  try {
    await api('POST', `chats/${id}/side`, { agent, ...chosen[agent], text });
    if ($('text').value === text) $('text').value = '';
    fit();
  } finally {
    sending = false;
    if (current?.chat.id === id) await openChat(id);
    else drawComposer();
  }
}));

function sayLeftOut(count) {
  if (count) $('left-out').textContent = `${count} hidden ${count === 1 ? 'file or folder was' : 'files or folders were'} left out`;
}
async function attach(files) {
  if (readOnly || $('composer').hidden) return;
  if (!current) {
    checkFiles(files, draft.files.length);
    draft.files.push(...files);
    return drawComposer();
  }
  const { id } = current.chat;
  checkFiles(files, current.attachments.filter((file) => !file.runId && !file.queuedId).length);
  $('send').disabled = true;
  try {
    for (const file of files) await upload(id, file);
  } finally {
    if (current?.chat.id === id) await openChat(id);
  }
}
$('attach').addEventListener('click', () => $('files').click());
$('attach-folder').addEventListener('click', () => $('folder-files').click());
$('files').addEventListener('change', guard(async () => {
  const files = [...$('files').files];
  $('files').value = ''; // So the same file can be chosen again.
  await attach(files);
}));
$('folder-files').addEventListener('change', guard(async () => {
  const raw = [...$('folder-files').files];
  $('folder-files').value = '';
  if (!raw.length) return;
  const rootName = (raw[0].webkitRelativePath || 'folder').split('/')[0] || 'folder';
  const entries = [];
  let skipped = 0;
  for (const file of raw) {
    const parts = (file.webkitRelativePath || file.name).split('/').slice(1);
    if (!parts.length || parts.some(skippedPart)) { skipped++; continue; }
    entries.push({ path: parts.join('/'), file });
  }
  await attach([{ _folder: true, name: rootName, files: entries.length, _entries: entries }]);
  sayLeftOut(skipped);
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
  const items = [...event.dataTransfer.items];
  const entries = items.map((item) => item.webkitGetAsEntry?.()).filter(Boolean);
  if (entries.some((entry) => entry.isDirectory)) {
    const collected = [];
    let skipped = 0;
    for (const entry of entries) {
      if (entry.isDirectory) {
        const folder = await collectFolderEntry(entry);
        skipped += folder.skipped;
        collected.push(folder);
      } else if (entry.isFile) {
        collected.push(await new Promise((resolve, reject) => entry.file(resolve, reject)));
      }
    }
    await attach(collected);
    return sayLeftOut(skipped);
  }
  await attach([...event.dataTransfer.files]);
}));
$('text').addEventListener('keydown', (event) => {
  // Enter also ends a word in some input methods. 229 is how WebKit says so.
  if (event.isComposing || event.keyCode === 229) return;
  if (!$('skills').hidden) {
    const options = listed();
    const now = options.findIndex((option) => option.ariaSelected === 'true');
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (event.key === 'Escape') { event.preventDefault(); return closeList(); }
    if (options.length && step) { event.preventDefault(); return markOption(options.at((now + step) % options.length)); }
    if (options.length && !event.shiftKey && (event.key === 'Enter' || event.key === 'Tab')) { event.preventDefault(); return options[now].click(); }
  }
  if (event.key !== 'Enter' || event.shiftKey || event.altKey) return;
  event.preventDefault();
  if (!$('send').hidden) $('composer').requestSubmit();
});
$('stop').addEventListener('click', guard(async () => {
  const run = mainWork();
  if (!run) return;
  $('stop').disabled = true;
  await api('POST', `runs/${run.id}/stop`);
}));
document.addEventListener('visibilitychange', guard(async () => {
  if (document.hidden) closeStream();
  else if (current) await openChat(current.chat.id);
  else {
    await loadChats();
    ensureStream();
    if (!$('library').hidden) await refreshLibrary();
  }
}));

/* Search and the side bar */

const narrow = matchMedia('(max-width: 860px)');
$('open-search').addEventListener('click', () => {
  if (narrow.matches) document.body.classList.add('nav-open');
  else if (document.body.classList.contains('nav-closed')) document.body.classList.add('nav-peek'); // Over the page, which stays still.
  $('search').hidden = false;
  $('open-search').hidden = true;
  $('search').focus();
});
const closeSearch = guard(async () => {
  const searched = $('search').value;
  $('search').value = '';
  $('search').hidden = true;
  $('open-search').hidden = false;
  if (searched) await loadChats(); // Not otherwise: a new list would swallow the click that closed the search.
  setTimeout(() => { if (!$('nav').matches(':hover, :focus-within')) document.body.classList.remove('nav-peek'); });
});
let typing;
$('search').addEventListener('input', () => {
  clearTimeout(typing);
  typing = setTimeout(guard(loadChats), 150);
});
$('search').addEventListener('keydown', (event) => { if (event.key === 'Escape') closeSearch(); });
$('search').addEventListener('blur', () => { if (!$('search').value) closeSearch(); });
function toggleNav() {
  document.body.classList.remove('nav-peek');
  document.body.classList.toggle(narrow.matches ? 'nav-open' : 'nav-closed');
  if (!narrow.matches) guardQuietly(() => api('PATCH', 'settings', { sidebar: document.body.classList.contains('nav-closed') ? 'closed' : 'open' }))();
}
/** A closed side bar comes out over the page while the mouse is on it. */
let hiding;
for (const id of ['edge', 'nav']) {
  $(id).addEventListener('pointerenter', (event) => {
    clearTimeout(hiding);
    if (id === 'edge' && event.pointerType === 'mouse' && !event.buttons) document.body.classList.add('nav-peek');
  });
  $(id).addEventListener('pointerleave', () => { hiding = setTimeout(() => { if ($('search').hidden) document.body.classList.remove('nav-peek'); }, 220); }); // A hand can slip.
}
$('desk').addEventListener('pointerdown', () => {
  document.body.classList.remove('nav-open');
  if (document.body.classList.contains('nav-peek') && !$('search').hidden) closeSearch();
});
$('toggle-nav').addEventListener('click', toggleNav);
/** Protheon.app has these in its menu. */
document.addEventListener('keydown', (event) => {
  if (native || !event.metaKey || event.ctrlKey || event.shiftKey || document.querySelector('dialog[open]')) return;
  const button = { k: 'open-search', f: 'open-find', j: 'toggle-files', '\\': 'toggle-nav' }[event.key];
  if (!button) return;
  event.preventDefault();
  $(button).click();
});

/* Quota, devices and settings */

const span = (minutes) => (minutes % 1440 ? `${Math.round(minutes / 60)} h` : `${minutes / 1440} d`);
const resetLabel = (time) => {
  const date = new Date(time);
  const now = new Date();
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  const day = sameDay ? '' : `${date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} `; // Joined here: Safari puts a wide "at" between them.
  return day + date.toLocaleTimeString('en-GB', { timeStyle: 'short' });
};
async function loadModels() {
  models = await api('GET', 'models');
  drawTuner();
  drawDefaultModels();
  if (current) draw();
}
let quotaReadAt = 0;
async function showQuota() {
  quotaReadAt = Date.now();
  quotas = await api('GET', 'quota');
  drawLimit();
  $('quota').replaceChildren(...agents.filter((item) => item.available || item.checking).map(({ name, checking }) => {
    if (checking) return element('section', { className: name }, element('h2', { textContent: names[name] }), element('p', { textContent: 'Checking…' }));
    const windows = quotas[name]?.windows ?? [];
    return element('section', { className: name }, element('h2', { textContent: names[name] }),
      ...windows.map(({ minutes, usedPercent, resetsAt }) => {
        const percent = Math.round(usedPercent);
        const meter = element('meter', { min: 0, max: 100, value: percent, ariaLabel: `${percent}% used` });
        return element('p', { title: resetsAt ? `Resets ${when(resetsAt)}` : '' },
          element('span', { textContent: span(minutes) }),
          meter,
          element('span', { className: percent >= 80 ? 'pct high' : 'pct', textContent: `${percent}%` }),
          ...(resetsAt ? [element('small', { className: 'reset' }, element('span', { className: 'unseen', textContent: 'Resets ' }), resetLabel(resetsAt))] : []));
      }),
      ...(windows.length ? [] : [element('p', { textContent: 'Usage unknown' })]));
  }));
}

const when = (time) => new Date(time).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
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
    text = `Protheon was last used on ${lease.deviceName}, ${when(lease.lastSeen)}, and is closed there.`;
    actions = [action('Use it here', 'lease/takeover', {})];
  } else if (lease.state === 'locked') {
    text = `Protheon is in use on ${lease.deviceName}, last seen ${when(lease.lastSeen)}. You can only read here for now.`;
    actions = [action('Move it here', 'lease/takeover', {}, `The latest work from ${lease.deviceName} may not have arrived yet. If you move now, it may be missing here. Move anyway?`)];
  } else if (lease.state === 'choose') {
    const { type, deviceName, createdAt, backupId } = lease.choice;
    text = {
      restore: `There are newer chats from ${deviceName}, ${when(createdAt)}.`,
      conflict: `This computer and ${deviceName} both have new chats that the other lacks. Choose which set to use. The other is kept as a file.`,
      unreadable: `The latest backup, ${when(createdAt)}, can't be opened. It may still be downloading. Wait and try again, or go on with the chats here.`,
    }[type];
    actions = [
      action(type === 'unreadable' ? 'Try again' : `Use the chats from ${deviceName}`, 'backups/restore', { backupId }),
      action('Use the chats here', 'lease/keep', {}),
    ];
  } else if (lease.state === 'offline') text = "The backup folder can't be opened. You can go on, but Protheon can't tell whether another computer is in use.";
  $('lease').hidden = !text;
  $('lease-text').textContent = text;
  $('lease-actions').replaceChildren(...actions);
  draw();
}
setInterval(guardQuietly(async () => { if (!document.hidden && !$('app').hidden) showLease((await api('GET', 'status')).lease); }), 15_000);
const refreshQuota = guardQuietly(async () => { if (!document.hidden && !$('app').hidden && Date.now() - quotaReadAt > 110_000) await showQuota(); });
setInterval(refreshQuota, 120_000); // Not faster: each read starts every agent's program for seconds.
document.addEventListener('visibilitychange', refreshQuota);

let theme = 'light';
const dusk = matchMedia('(prefers-color-scheme: dark)');
function setTheme(value = theme) {
  theme = value;
  const now = theme === 'auto' ? (dusk.matches ? 'dark' : 'light') : theme;
  document.documentElement.dataset.theme = now;
  for (const input of $('theme').querySelectorAll('input')) input.checked = input.value === theme;
  water?.theme(now === 'dark');
}
dusk.addEventListener('change', () => setTheme());
$('theme').addEventListener('change', guard(async (event) => setTheme((await api('PATCH', 'settings', { theme: event.target.value })).theme)));

function setFigure(value) {
  const old = codexFigure;
  codexFigure = value === 'grass' ? 'grass' : 'codex';
  for (const input of $('figure').querySelectorAll('input')) input.checked = input.value === value;
  if (old === codexFigure) return;
  for (const node of document.querySelectorAll(`.figure[data-name=${old}]`)) {
    const next = figures(codexFigure, node.dataset.busy === 'true');
    if (next) node.replaceWith(Object.assign(next, { className: node.className, title: node.title }));
  }
}
$('figure').addEventListener('change', guard(async (event) => setFigure((await api('PATCH', 'settings', { figure: event.target.value })).figure)));

function setDefaultModels(value) {
  if (!value) return;
  defaultModels = value;
  drawDefaultModels();
  drawTuner();
}
function drawDefaultModels() {
  const box = $('default-models');
  if (!box) return;
  box.replaceChildren(...defaultModelScopes.map(([scope, title]) => {
    const group = element('fieldset', { className: 'default-model-scope' }, element('legend', { textContent: title }));
    for (const agentName of ['claude', 'codex', 'gemini']) {
      const offered = (models[agentName] ?? []).filter((item) => !item.locked);
      const saved = defaultModels?.[scope]?.[agentName] ?? '';
      const selectId = `default-model-${scope}-${agentName}`;
      const select = element('select', { id: selectId });
      select.append(new Option('Auto', ''));
      for (const item of offered) select.append(new Option(nameOf(item), item.id));
      if (saved && !offered.some((item) => item.id === saved)) {
        select.append(new Option(offered.length ? `${saved} (unavailable — using Auto)` : saved, saved));
      }
      select.value = saved;
      select.addEventListener('change', inSettings(async () => {
        const res = await api('PATCH', 'settings', { defaultModels: { [scope]: { [agentName]: select.value || null } } });
        setDefaultModels(res.defaultModels);
      }));
      group.append(element('label', { className: 'default-model-row', htmlFor: selectId },
        element('span', { textContent: names[agentName] }), select));
    }
    return group;
  }));
}

function showSettings(settings) {
  if (settings.defaultModels) setDefaultModels(settings.defaultModels);
  $('backup-folder').value = settings.backupFolder ?? '';
  $('daily').checked = settings.dailyBackup;
  $('backup-now').disabled = !settings.backupFolder;
  $('settings-problem').textContent = settings.problem ?? '';
  $('backups').replaceChildren(...settings.backups.map(({ id, createdAt }) => {
    const button = element('button', { type: 'button', textContent: 'Restore' });
    const time = when(createdAt);
    button.addEventListener('click', inSettings(async () => {
      if (!confirm(`Replace every chat on this computer with the backup from ${time}? Protheon keeps the current chats as a file first.`)) return;
      await api('POST', 'backups/restore', { backupId: id });
      location.reload();
    }));
    return element('li', {}, time, button);
  }));
  if (!settings.backups.length) $('backups').append(element('li', { textContent: 'No backups yet' }));
  if (settings.officeTools) {
    const blocked = (settings.officeTools.unavailableAgents ?? []).map((name) => names[name] ?? name);
    $('office-status').replaceChildren(
      settings.officeTools.installed
        ? `Installed. Agents can read these libraries to create .docx, .xlsx and .pptx files without internet.${blocked.length ? ` Not available in ${blocked.join(', ')} (Node.js could not start inside its sandbox).` : ''}`
        : 'Not installed. To let agents create Word, Excel and PowerPoint files offline, run: ',
      ...(settings.officeTools.installed ? [] : [element('code', { textContent: settings.officeTools.command })]),
    );
  }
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
const drawMemoryCount = () => {
  const len = $('memory-text').value.length;
  $('memory-count').textContent = `${whole.format(len)} of 8,000`;
};
async function openMemory(appendText = '') {
  const { text } = await api('GET', 'memory');
  $('memory-text').value = appendText ? (text ? `${text}\n${appendText}` : appendText) : text;
  $('memory-problem').textContent = '';
  $('memory-dialog').querySelector('[type=submit]').disabled = readOnly;
  $('memory-text').readOnly = readOnly;
  drawMemoryCount();
  $('memory-dialog').showModal();
  $('memory-text').focus();
}
$('open-memory').addEventListener('click', guard(() => openMemory()));
$('memory-text').addEventListener('input', drawMemoryCount);
$('memory-cancel').addEventListener('click', () => $('memory-dialog').close());
$('memory-dialog').addEventListener('submit', async (event) => {
  event.preventDefault();
  const submit = $('memory-dialog').querySelector('[type=submit]');
  submit.disabled = true;
  $('memory-problem').textContent = '';
  try {
    await api('PUT', 'memory', { text: $('memory-text').value });
    $('memory-dialog').close();
  } catch (error) {
    $('memory-problem').textContent = error.message;
  } finally {
    submit.disabled = readOnly;
  }
});

let editingSchedule = null;
const dayLabels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const fmtDays = (mask) => dayLabels.filter((_, i) => (mask & (1 << i)) !== 0).join(', ');
const fmtMinute = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
async function loadSchedules() {
  const { schedules } = await api('GET', 'schedules');
  $('schedules-list').replaceChildren(...(schedules.length ? schedules.map((item) => {
    const toggle = element('input', { type: 'checkbox', checked: item.enabled, disabled: readOnly, ariaLabel: `Enable ${item.name}` });
    toggle.addEventListener('change', guard(async () => {
      await api('PATCH', `schedules/${item.id}`, { enabled: toggle.checked });
      await loadSchedules();
    }));
    const runBtn = element('button', { type: 'button', className: 'quiet', textContent: 'Run now', disabled: readOnly });
    runBtn.addEventListener('click', guard(async () => {
      runBtn.disabled = true;
      try {
        const { chatId } = await api('POST', `schedules/${item.id}/run`);
        $('schedules-dialog').close();
        await openChat(chatId);
      } finally {
        runBtn.disabled = readOnly;
      }
    }));
    const editBtn = element('button', { type: 'button', className: 'quiet', textContent: 'Edit', disabled: readOnly });
    editBtn.addEventListener('click', () => fillScheduleForm(item));
    const delBtn = element('button', { type: 'button', className: 'quiet', textContent: 'Delete', disabled: readOnly });
    delBtn.addEventListener('click', guard(async () => {
      if (!confirm(`Delete schedule “${item.name}”? Existing chats stay.`)) return;
      await api('DELETE', `schedules/${item.id}`);
      if (editingSchedule === item.id) fillScheduleForm(null);
      await loadSchedules();
    }));
    const meta = [
      `${fmtDays(item.days)} ${fmtMinute(item.minuteOfDay)}`,
      names[item.agent] ?? item.agent,
      item.nextAt ? `Next: ${when(item.nextAt)}` : 'Off',
      item.lastProblem || lastResults[chats.find(({ id }) => id === item.lastChatId)?.lastRun?.status],
    ].filter(Boolean).join(' · ');
    return element('li', {}, toggle, element('strong', { textContent: item.name }), element('small', { textContent: meta }), runBtn, editBtn, delBtn);
  }) : [element('li', { className: 'notice', textContent: 'No schedules yet' })]));
}
/** The models and efforts of the chosen agent. One that is not offered now stays in the list, so saving doesn't lose it. */
function drawScheduleTuner(model, effort) {
  const schedAgent = $('sched-agent').value;
  const offered = (models[schedAgent] ?? []).filter((item) => !item.locked);
  const known = !model || offered.some((item) => item.id === model);
  const { model: defModel, id: defId } = effectiveDefaultModel(schedAgent, 'schedule');
  const defLabel = defModel ? `Default (${nameOf(defModel)})` : defId ? `Default (${defId})` : 'Default';
  $('sched-model').replaceChildren(new Option(defLabel, ''), ...offered.map((item) => new Option(nameOf(item), item.id)), ...(known ? [] : [new Option(modelName(model), model)]));
  $('sched-model').value = model;
  const using = offered.find((item) => (model ? item.id === model : item.id === defId));
  const levels = Object.keys(efforts).filter((level) => !using || using.efforts.includes(level));
  $('sched-effort').replaceChildren(new Option('Auto', ''), ...levels.map((level) => new Option(efforts[level], level)));
  $('sched-effort').value = levels.includes(effort) ? effort : '';
}
$('sched-agent').addEventListener('change', () => drawScheduleTuner('', ''));
$('sched-model').addEventListener('change', () => drawScheduleTuner($('sched-model').value, $('sched-effort').value));
$('sched-project').addEventListener('change', () => {
  const project = projects.find(({ id }) => id === $('sched-project').value);
  if (project) $('sched-workspace').value = project.workspace;
});
const lastResults = { succeeded: 'Last run finished', failed: 'Last run failed', stopped: 'Last run was stopped', quota_exhausted: 'Last run ran out of quota', queued: 'Waiting now', running: 'Working now' };
function fillScheduleForm(item) {
  editingSchedule = item?.id ?? null;
  $('schedule-form-title').textContent = item ? 'Edit schedule' : 'New schedule';
  $('sched-name').value = item?.name ?? '';
  $('sched-text').value = item?.text ?? '';
  $('sched-agent').value = item?.agent ?? agent;
  drawScheduleTuner(item?.model ?? '', item?.effort ?? '');
  $('sched-project').replaceChildren(new Option('No project', ''), ...projects.map(({ id, name }) => new Option(name, id)));
  $('sched-project').value = item?.projectId ?? '';
  $('sched-workspace').value = item?.workspace ?? '';
  $('sched-time').value = item ? fmtMinute(item.minuteOfDay) : '09:00';
  $('sched-network').checked = Boolean(item?.network);
  const mask = item ? item.days : 2; // Monday by default
  for (const input of $('sched-days').querySelectorAll('input')) input.checked = (mask & (1 << Number(input.value))) !== 0;
  $('sched-problem').textContent = '';
}
$('open-schedules').addEventListener('click', guard(async () => {
  fillScheduleForm(null);
  $('sched-save').disabled = readOnly;
  $('schedules-dialog').showModal();
  await loadSchedules();
}));
$('sched-close').addEventListener('click', () => $('schedules-dialog').close());
$('schedule-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('sched-problem').textContent = '';
  const days = [...$('sched-days').querySelectorAll('input:checked')].reduce((acc, el) => acc | (1 << Number(el.value)), 0);
  const [hh, mm] = $('sched-time').value.split(':').map(Number);
  const payload = {
    name: $('sched-name').value,
    text: $('sched-text').value,
    agent: $('sched-agent').value,
    model: $('sched-model').value,
    effort: $('sched-effort').value,
    projectId: $('sched-project').value || null,
    workspace: $('sched-workspace').value.trim() || undefined,
    days,
    minuteOfDay: (hh || 0) * 60 + (mm || 0),
    network: $('sched-network').checked,
  };
  try {
    if (editingSchedule) await api('PATCH', `schedules/${editingSchedule}`, payload);
    else await api('POST', 'schedules', payload);
    fillScheduleForm(null);
    await loadSchedules();
  } catch (error) {
    $('sched-problem').textContent = error.message;
  }
});

$('open-settings').addEventListener('click', () => {
  $('settings').showModal();
  void inSettings(async () => showSettings(await api('GET', 'settings')))();
});
$('settings-close').addEventListener('click', () => $('settings').close());
$('settings').addEventListener('submit', inSettings(async () => {
  const backupFolder = readPath('backup-folder');
  showSettings(await api('PUT', 'settings', { backupFolder, dailyBackup: $('daily').checked }));
  showLease((await api('GET', 'status')).lease);
  $('live').textContent = 'Saved';
}));
$('backup-now').addEventListener('click', inSettings(async () => {
  await api('POST', 'backups');
  showSettings(await api('GET', 'settings'));
  $('live').textContent = 'Backed up';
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
    ...(problem.command ? [element('pre', { textContent: problem.command, tabIndex: 0 }), copyButton(() => problem.command, 'Copy command')] : []))));
  return agents.filter((item) => item.available);
}

$('check-again').addEventListener('click', guard(async () => {
  $('check-again').disabled = true;
  try {
    showAgents(await api('POST', 'status'));
    guard(showQuota)();
    guardQuietly(loadModels)();
    $('live').textContent = 'Checked';
    draw();
  } finally {
    $('check-again').disabled = false;
  }
}));

function applyAgentUpdate(status) {
  const readyAgents = showAgents(status);
  guardQuietly(showQuota)();
  guardQuietly(loadModels)();
  if (!agents.some((item) => item.checking) && !readyAgents.length) {
    showProblem('No agent is ready yet. The bottom of the sidebar says what to do');
  } else if (readyAgents.length) {
    showProblem('');
  }
}

async function waitForBackgroundChecks() {
  while (agents.some((item) => item.checking)) {
    await new Promise((resolve) => setTimeout(resolve, 400));
    if (!agents.some((item) => item.checking)) break;
    try {
      applyAgentUpdate(await api('GET', 'status'));
    } catch {
      break;
    }
  }
}

if (native) {
  document.documentElement.classList.add('native');
  $('workspace-help').textContent = 'Leave this empty and Protheon makes a new folder in ~/Samut.';
}
await guard(async () => {
  showPage('home');
  let opening;
  if (!location.hash) {
    $('app').hidden = false;
    opening = openApp();
  }
  let available;
  try {
    opening?.step(0.25, 'Loading Protheon');
    const status = await whenReady();
    setTheme(status.theme);
    setFigure(status.figure);
    setDefaultModels(status.defaultModels);
    document.body.classList.toggle('nav-closed', status.sidebar === 'closed');
    available = showAgents(status);
    opening?.step(0.65, 'Loading your chats');
    await Promise.all([
      loadChats(),
      Promise.race([document.fonts?.ready ?? Promise.resolve(), new Promise((resolve) => setTimeout(resolve, 350))]),
    ]);
    await opening?.step(1, 'Ready');
    $('app').hidden = false;
    const wanted = chats.find((chat) => `#${chat.id}` === location.hash);
    await (wanted ? openChat(wanted.id) : location.hash === '#work' ? goWork() : location.hash === '#library' ? goLibrary() : goHome());
  } finally {
    opening?.leave();
  }
  guardQuietly(showQuota)();
  guardQuietly(loadModels)();
  if (agents.some((item) => item.checking)) void waitForBackgroundChecks();
  else if (!available.length) showProblem('No agent is ready yet. The bottom of the sidebar says what to do');
  await native?.postMessage({ do: 'ready' });
})();
