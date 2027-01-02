export function parseQuestionCard(text) {
  if (typeof text !== 'string') return null;
  const matches = [...text.matchAll(/```protheon-question\s*\n([\s\S]*?)\n```/g)];
  if (!matches.length) return null;
  try {
    const data = JSON.parse(matches.at(-1)[1]);
    if (!data || typeof data.question !== 'string' || !data.question.trim()) return null;
    if (!Array.isArray(data.options)) return null;
    const options = data.options
      .filter((item) => typeof item === 'string' && item.trim())
      .map((item) => item.trim().slice(0, 200))
      .slice(0, 6);
    if (options.length < 2) return null;
    return { question: data.question.trim().slice(0, 400), options };
  } catch {
    return null;
  }
}

/** Agent text is untrusted: it becomes text nodes only, never HTML. Links go to http and https only, and images are never loaded. */
export function renderText(text, doc) {
  const el = (tag, ...children) => {
    const node = doc.createElement(tag);
    node.append(...children);
    return node;
  };

  // Thai has no spaces between words, so markers count wherever they stand.
  const inlineRule = /(`+)(?<code>.+?)\1(?!`)|\*\*(?<bold>[^\n]+?)\*\*(?!\*)|~~(?<gone>[^\n]+?)~~|(?<![\w*])\*(?<em>[^\s*](?:[^*\n]*[^\s*])?)\*(?![\w*])|!?\[(?<label>[^\]\n]{0,1000})\]\((?<href>https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\)|(?<url>https?:\/\/[^\s<>"'`]*[^\s<>"'`.,;:!?)\]}*])/gu;
  const link = (href, ...children) => Object.assign(el('a', ...children), { href, title: href, target: '_blank', rel: 'noreferrer' });
  const inline = (source) => {
    const nodes = [];
    let end = 0;
    for (const match of source.matchAll(inlineRule)) {
      if (match.index > end) nodes.push(source.slice(end, match.index));
      end = match.index + match[0].length;
      const { code, bold, gone, em, label, href, url } = match.groups;
      if (code !== undefined) nodes.push(el('code', code));
      else if (bold !== undefined) nodes.push(el('strong', ...inline(bold)));
      else if (gone !== undefined) nodes.push(el('del', ...inline(gone)));
      else if (em !== undefined) nodes.push(el('em', ...inline(em)));
      else nodes.push(link(href ?? url, label || href || url));
    }
    if (end < source.length) nodes.push(source.slice(end));
    return nodes;
  };

  const fence = /^\s*(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/;
  const item = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
  const isRow = (line) => line?.includes('|');
  const isRule = (line) => /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(line ?? '') && line.includes('|');
  const cells = (line) => line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((cell) => cell.trim().replaceAll('\\|', '|'));
  const starts = (lines, i) => fence.test(lines[i]) || /^\s*(#{1,6}\s|>)/.test(lines[i]) || item.test(lines[i]) || /^\s*([-*_])(\s*\1){2,}\s*$/.test(lines[i]) || (isRow(lines[i]) && isRule(lines[i + 1]));

  const blocks = (lines, depth = 0) => {
    const nodes = [];
    for (let i = 0; i < lines.length;) {
      const line = lines[i];
      const opened = fence.exec(line);
      const heading = /^\s*(#{1,6})\s+(.*?)\s*#*$/.exec(line);
      if (!line.trim()) i++;
      else if (opened) {
        const body = [];
        const closed = (other) => other.trim().startsWith(opened[1]) && !other.trim().slice(opened[1].length).replaceAll(opened[1][0], '').trim();
        for (i++; i < lines.length && !closed(lines[i]); i++) body.push(lines[i]);
        i++;
        const pre = el('pre', el('code', body.join('\n')));
        if (opened[2]) pre.title = opened[2];
        nodes.push(pre);
      } else if (heading) {
        nodes.push(el(`h${Math.min(6, heading[1].length + 2)}`, ...inline(heading[2]))); // The page's own headings come first.
        i++;
      } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
        nodes.push(el('hr'));
        i++;
      } else if (isRow(line) && isRule(lines[i + 1])) {
        const head = cells(line);
        const row = (tag, values) => el('tr', ...head.map((_, n) => el(tag, ...inline(values[n] ?? ''))));
        const rows = [];
        for (i += 2; isRow(lines[i]); i++) rows.push(row('td', cells(lines[i])));
        nodes.push(el('table', el('thead', row('th', head)), el('tbody', ...rows)));
      } else if (/^\s*>/.test(line) && depth < 8) {
        const body = [];
        for (; i < lines.length && /^\s*>/.test(lines[i]); i++) body.push(lines[i].replace(/^\s*> ?/, ''));
        const alert = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i.exec(body[0] ?? '');
        if (alert) {
          const kind = alert[1].toLowerCase();
          const title = alert[1][0].toUpperCase() + alert[1].slice(1).toLowerCase();
          const rest = alert[2] ? [alert[2], ...body.slice(1)] : body.slice(1);
          nodes.push(Object.assign(
            el('blockquote', Object.assign(el('p', title), { className: 'callout-title' }), ...blocks(rest, depth + 1)),
            { className: `callout callout-${kind}` },
          ));
        } else {
          nodes.push(el('blockquote', ...blocks(body, depth + 1)));
        }
      } else if (item.test(line) && depth < 8) {
        const [, indent, marker] = item.exec(line);
        const ordered = /\d/.test(marker);
        const list = el(ordered ? 'ol' : 'ul');
        if (ordered && parseInt(marker) !== 1) list.start = parseInt(marker);
        while (i < lines.length) {
          const next = item.exec(lines[i]);
          if (!next || next[1].length > indent.length + 1 || next[1].length < indent.length || /\d/.test(next[2]) !== ordered) break;
          const body = [next[3]];
          const inner = next[0].length - next[3].length;
          for (i++; i < lines.length; i++) {
            const deeper = lines[i].search(/\S/);
            if (deeper < 0 ? (lines[i + 1] ?? '').search(/\S/) > indent.length : deeper > indent.length) body.push(lines[i].slice(Math.min(inner, Math.max(deeper, 0))));
            else break;
          }
          const task = /^\[([ xX])\]\s+/.exec(body[0]);
          if (task) body[0] = `${task[1] === ' ' ? '☐' : '☑'} ${body[0].slice(task[0].length)}`;
          const inside = blocks(body, depth + 1);
          // A plain item needs no paragraph of its own.
          list.append(el('li', ...(inside[0] && /^p$/i.test(inside[0].tagName) ? [...inside[0].childNodes, ...inside.slice(1)] : inside)));
          let blank = i;
          while (blank < lines.length && !lines[blank].trim()) blank++;
          if (blank > i && item.exec(lines[blank] ?? '')?.[1].length === indent.length) i = blank;
        }
        nodes.push(list);
      } else {
        const body = [line.trim()];
        for (i++; i < lines.length && lines[i].trim() && !starts(lines, i); i++) body.push(lines[i].trim());
        nodes.push(el('p', ...inline(body.join('\n'))));
      }
    }
    return nodes;
  };
  return blocks(text.split('\n'));
}
