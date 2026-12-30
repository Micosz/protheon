import type { Db } from './db.ts';

const authorNames: Record<string, string> = { user: 'You', claude: 'Claude', codex: 'Codex', gemini: 'Gemini' };

const formatDate = (ms: number) =>
  new Intl.DateTimeFormat('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(ms));

const cleanLine = (text: string) => text.replace(/[\r\n]+/g, ' ').trim();

/** Builds a safe filename stem from a chat title: no path/control chars, no leading dot, max 100 code points. */
export function safeExportName(title: string): string {
  const replaced = title.replace(/[\/\\:"*?<>|\x00-\x1f\x7f]/g, '_').replace(/^\.+/, '').trim();
  const capped = [...replaced].slice(0, 100).join('').replace(/^\.+/, '').trim();
  return capped || 'chat';
}

/** Builds a Content-Disposition attachment header that cannot be injected by special characters. */
export function exportDisposition(title: string): string {
  const safe = safeExportName(title);
  const ascii = safe.replace(/[^\x20-\x7e]|["\\;]/g, '_').replace(/^\.+/, '').trim() || 'chat';
  return `attachment; filename="${ascii}.md"; filename*=UTF-8''${encodeURIComponent(`${safe}.md`)}`;
}

/** Renders a chat's saved messages as Markdown, excluding messages replaced by an edit. */
export function exportChatMarkdown(db: Db, chat: { id: string; title: string }, now = Date.now()): string {
  const rows = db.all<{
    runId: string; author: string; kind: string; text: string; partial: number;
    createdAt: number; model: string | null;
  }>(`
    SELECT m.run_id AS runId, m.author, m.kind, m.text, m.partial, m.created_at AS createdAt, r.model
    FROM messages m
    JOIN runs r ON r.id = m.run_id
    WHERE m.chat_id = ? AND r.replaced_at IS NULL
    ORDER BY m.seq`, chat.id);

  const attachedByRun = new Map<string, string[]>();
  for (const row of db.all<{ runId: string; name: string }>(
    'SELECT run_id AS runId, name FROM attachments WHERE chat_id = ? AND run_id IS NOT NULL ORDER BY rowid',
    chat.id,
  )) {
    const list = attachedByRun.get(row.runId) ?? [];
    list.push(cleanLine(row.name));
    attachedByRun.set(row.runId, list);
  }

  const parts = [
    `# ${cleanLine(chat.title) || 'Chat'}`,
    `Exported from Protheon on ${formatDate(now)}`,
  ];

  for (const row of rows) {
    const who = authorNames[row.author] ?? row.author;
    const withModel = row.author !== 'user' && row.model ? `${who} (${cleanLine(row.model)})` : who;
    const tags = [
      row.kind === 'review' ? 'review' : row.kind === 'side' ? 'Aside' : '',
      row.partial ? 'unfinished' : '',
    ].filter(Boolean);
    const heading = `## ${tags.length ? `${withModel}, ${tags.join(', ')}` : withModel} · ${formatDate(row.createdAt)}`;
    parts.push(heading);
    if (row.text) parts.push(row.text);
    if (row.author === 'user') {
      const attached = attachedByRun.get(row.runId);
      if (attached?.length) parts.push(`Attached: ${attached.join(', ')}`);
    }
  }

  return `${parts.join('\n\n')}\n`;
}
