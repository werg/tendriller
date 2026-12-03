// Safe, zero-dependency DOM Markdown renderer for Tendriller chat, plans, and widgets.
// Builds DOM nodes directly (never innerHTML), supports GitHub-style formatting,
// task lists, tables, fenced code blocks, @handle mention chips, and branch-aware
// Tendriller deep links (`#/plans/…`, `#/widgets/…`, `#~branch/…`, `~branch/…`).

const safeUrl = (raw, resolveLink) => {
  const value = String(raw ?? '').trim();
  if (!value) return null;
  if (typeof resolveLink === 'function') {
    const resolved = resolveLink(value);
    if (resolved) return resolved;
  }
  if (value.startsWith('#/') || /^#~[a-z0-9][a-z0-9_-]{0,47}(?:\/.*)?$/u.test(value)) {
    return { kind: 'spa', href: value };
  }
  if (/^~[a-z0-9][a-z0-9_-]{0,47}(?:\/.*)?$/u.test(value)) {
    return { kind: 'branch', href: value };
  }
  try {
    const u = new URL(value, typeof location !== 'undefined' ? location.href : 'https://tendriller.invalid/');
    if (u.protocol === 'http:' || u.protocol === 'https:') return { kind: 'external', href: u.href };
  } catch { /* unsafe */ }
  return null;
};

/** Render inline markdown tokens (code, bold, italic, strike, links, @mentions) into a DocumentFragment. */
export function renderInlineMarkdown(text, { resolveLink, onMentionClick, onNavigate } = {}) {
  const frag = document.createDocumentFragment();
  const src = String(text ?? '');
  // Ordered token regex: inline code, markdown link, bare URL, bold, strike, italic, @handle mention.
  const tokenRe = /`([^`\n]+)`|\[([^\]]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>()]+)|\*\*([^*\n]+)\*\*|~~([^~\n]+)~~|\*([^*\n]+)\*|(?<=^|[\s([{"'])@([a-z][a-z0-9_-]{1,31})\b/gu;
  let last = 0;
  for (const m of src.matchAll(tokenRe)) {
    const index = m.index ?? 0;
    if (index > last) frag.append(document.createTextNode(src.slice(last, index)));
    if (m[1] !== undefined) {
      const code = document.createElement('code');
      code.className = 'md-code';
      code.textContent = m[1];
      frag.append(code);
    } else if (m[2] !== undefined && m[3] !== undefined) {
      const resolved = safeUrl(m[3], resolveLink);
      if (resolved) {
        const a = document.createElement('a');
        a.href = resolved.href;
        a.textContent = m[2];
        a.className = resolved.kind === 'external' ? 'md-link md-link-ext' : 'md-link md-link-deep';
        if (resolved.kind === 'external') {
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
        } else if (typeof onNavigate === 'function' && resolved.kind === 'spa') {
          a.addEventListener('click', ev => {
            if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
            ev.preventDefault();
            onNavigate(resolved);
          });
        }
        frag.append(a);
      } else {
        frag.append(document.createTextNode(m[2]));
      }
    } else if (m[4] !== undefined) {
      const resolved = safeUrl(m[4], resolveLink);
      if (resolved) {
        const a = document.createElement('a');
        a.href = resolved.href;
        a.textContent = m[4];
        a.className = 'md-link md-link-ext';
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        frag.append(a);
      } else {
        frag.append(document.createTextNode(m[4]));
      }
    } else if (m[5] !== undefined) {
      const strong = document.createElement('strong');
      strong.append(renderInlineMarkdown(m[5], { resolveLink, onMentionClick, onNavigate }));
      frag.append(strong);
    } else if (m[6] !== undefined) {
      const del = document.createElement('del');
      del.textContent = m[6];
      frag.append(del);
    } else if (m[7] !== undefined) {
      const em = document.createElement('em');
      em.textContent = m[7];
      frag.append(em);
    } else if (m[8] !== undefined) {
      const handle = m[8].toLowerCase();
      const pill = document.createElement(onMentionClick ? 'button' : 'span');
      if (onMentionClick) pill.type = 'button';
      pill.className = 'md-mention';
      pill.dataset.handle = handle;
      pill.textContent = `@${handle}`;
      if (onMentionClick) pill.addEventListener('click', () => onMentionClick(handle));
      frag.append(pill);
    }
    last = index + m[0].length;
  }
  if (last < src.length) frag.append(document.createTextNode(src.slice(last)));
  return frag;
}

/**
 * Render block Markdown (headings, paragraphs, fenced code, lists, task checklists,
 * blockquotes, horizontal rules, pipe tables) into a DocumentFragment.
 */
export function renderMarkdown(source, options = {}) {
  const frag = document.createDocumentFragment();
  const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }

    // Fenced code block
    const fence = /^```([A-Za-z0-9_+-]*)\s*$/.exec(line.trim());
    if (fence) {
      const lang = fence[1] || '';
      const buf = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i].trim())) {
        buf.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      const wrap = document.createElement('div');
      wrap.className = 'md-pre-wrap';
      if (lang) {
        const tag = document.createElement('span');
        tag.className = 'md-pre-lang';
        tag.textContent = lang;
        wrap.append(tag);
      }
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = buf.join('\n');
      pre.append(code);
      wrap.append(pre);
      frag.append(wrap);
      continue;
    }

    // Horizontal rule
    if (/^(?:---+|\*\*\*+|___+)\s*$/.test(line.trim())) {
      frag.append(document.createElement('hr'));
      i++;
      continue;
    }

    // Heading
    const heading = /^(#{1,6})\s+(.+)$/.exec(line.trim());
    if (heading) {
      const level = Math.min(6, Math.max(1, heading[1].length));
      const h = document.createElement(`h${options.compact ? Math.min(6, level + 2) : level}`);
      h.className = 'md-h';
      h.append(renderInlineMarkdown(heading[2].trim(), options));
      frag.append(h);
      i++;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      const bq = document.createElement('blockquote');
      bq.className = 'md-quote';
      bq.append(renderMarkdown(quoteLines.join('\n'), options));
      frag.append(bq);
      continue;
    }

    // Pipe table
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      const splitRow = row => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
      const headers = splitRow(line);
      i += 2;
      const bodyRows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        bodyRows.push(splitRow(lines[i]));
        i++;
      }
      const wrap = document.createElement('div');
      wrap.className = 'md-table-wrap';
      const table = document.createElement('table');
      table.className = 'md-table';
      const thead = document.createElement('thead');
      const trH = document.createElement('tr');
      for (const cell of headers) {
        const th = document.createElement('th');
        th.append(renderInlineMarkdown(cell, options));
        trH.append(th);
      }
      thead.append(trH);
      table.append(thead);
      const tbody = document.createElement('tbody');
      for (const row of bodyRows) {
        const tr = document.createElement('tr');
        for (let c = 0; c < headers.length; c++) {
          const td = document.createElement('td');
          td.append(renderInlineMarkdown(row[c] ?? '', options));
          tr.append(td);
        }
        tbody.append(tr);
      }
      table.append(tbody);
      wrap.append(table);
      frag.append(wrap);
      continue;
    }

    // Unordered / Task list
    if (/^\s*[-*+]\s+/.test(line)) {
      const ul = document.createElement('ul');
      ul.className = 'md-list';
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const body = lines[i].replace(/^\s*[-*+]\s+/, '');
        const li = document.createElement('li');
        const task = /^\[( |x|X)\]\s+(.*)$/.exec(body);
        if (task) {
          li.className = 'md-task';
          const checked = task[1].toLowerCase() === 'x';
          li.dataset.done = String(checked);
          const box = document.createElement('span');
          box.className = 'md-check';
          box.textContent = checked ? '✓' : '';
          box.setAttribute('aria-hidden', 'true');
          const txt = document.createElement('span');
          txt.append(renderInlineMarkdown(task[2], options));
          li.append(box, txt);
        } else {
          li.append(renderInlineMarkdown(body, options));
        }
        ul.append(li);
        i++;
      }
      frag.append(ul);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const ol = document.createElement('ol');
      ol.className = 'md-list';
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const li = document.createElement('li');
        li.append(renderInlineMarkdown(lines[i].replace(/^\s*\d+\.\s+/, ''), options));
        ol.append(li);
        i++;
      }
      frag.append(ol);
      continue;
    }

    // Paragraph (join contiguous plain lines)
    const para = [];
    while (
      i < lines.length
      && lines[i].trim()
      && !/^```/.test(lines[i].trim())
      && !/^#{1,6}\s+/.test(lines[i].trim())
      && !/^\s*>\s?/.test(lines[i])
      && !/^\s*[-*+]\s+/.test(lines[i])
      && !/^\s*\d+\.\s+/.test(lines[i])
      && !/^(?:---+|\*\*\*+|___+)\s*$/.test(lines[i].trim())
    ) {
      para.push(lines[i]);
      i++;
    }
    const p = document.createElement('p');
    p.className = 'md-p';
    para.forEach((segment, idx) => {
      if (idx > 0) p.append(document.createElement('br'));
      p.append(renderInlineMarkdown(segment, options));
    });
    frag.append(p);
  }

  return frag;
}

export const MARKDOWN_STYLE = String.raw`
.md-p{margin:0 0 .55em;line-height:1.55;overflow-wrap:anywhere}.md-p:last-child{margin-bottom:0}
.md-h{margin:.9em 0 .4em;line-height:1.25;letter-spacing:-.015em;font-weight:750}.md-h:first-child{margin-top:0}
.md-code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.86em;padding:1px 5px;border-radius:5px;background:color-mix(in srgb,currentColor 8%,transparent)}
.md-pre-wrap{position:relative;margin:.6em 0}
.md-pre-lang{position:absolute;top:6px;right:10px;font-size:.68rem;font-weight:700;text-transform:uppercase;letter-spacing:.06em;opacity:.6;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.md-pre-wrap pre{margin:0;padding:12px 14px;border-radius:10px;overflow-x:auto;background:var(--surface-2,#f1eee7);border:1px solid var(--border,#e3dfd6);font:12.5px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.md-quote{margin:.6em 0;padding:8px 14px;border-left:3px solid var(--accent,#1f5f5b);background:color-mix(in srgb,var(--accent,#1f5f5b) 6%,transparent);border-radius:0 8px 8px 0}
.md-list{margin:.4em 0 .6em;padding-left:1.35em;display:grid;gap:4px}.md-list:last-child{margin-bottom:0}
.md-task{list-style:none;margin-left:-1.35em;display:flex;align-items:flex-start;gap:8px}
.md-check{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;flex:none;margin-top:3px;border-radius:4px;border:1.5px solid var(--border-strong,#c4beb2);font-size:.7rem;font-weight:800}
.md-task[data-done=true] .md-check{background:var(--accent,#1f5f5b);border-color:var(--accent,#1f5f5b);color:var(--on-accent,#fff)}
.md-task[data-done=true]>span:last-child{opacity:.72;text-decoration:line-through}
.md-table-wrap{overflow-x:auto;margin:.6em 0}
.md-table{width:100%;border-collapse:collapse;font-size:.88rem}
.md-table th,.md-table td{padding:7px 10px;border-bottom:1px solid var(--border,#e3dfd6);text-align:left}
.md-table th{font-size:.74rem;text-transform:uppercase;letter-spacing:.05em;color:var(--text-secondary,#5b6270)}
.md-link{color:var(--accent,#1f5f5b);text-decoration:underline;text-underline-offset:2px}
.md-link-deep{font-weight:600;padding:1px 6px;border-radius:6px;background:color-mix(in srgb,var(--accent,#1f5f5b) 11%,transparent);text-decoration:none}
.md-link-deep:hover{background:color-mix(in srgb,var(--accent,#1f5f5b) 20%,transparent)}
.md-mention{display:inline-flex;align-items:center;font:inherit;font-size:.88em;font-weight:700;padding:0 6px;border-radius:6px;background:color-mix(in srgb,var(--accent,#1f5f5b) 14%,transparent);color:var(--accent,#1f5f5b);border:0;cursor:pointer}
`;
