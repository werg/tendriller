// Safe, zero-dependency DOM Markdown renderer for Tendriller chat, plans, and widgets.
// Builds DOM nodes directly (never innerHTML), supports GitHub-style formatting,
// task lists, tables, fenced code blocks, @handle & typed entity mention chips
// (`@plan:<slug>`, `@tool:<id>`, `@widget:<id>`, `@worktree:<branch>`, `#<channel>`),
// and branch-aware Tendriller deep links (`#/plans/…`, `#/widgets/…`, `#~branch/…`, `~branch/…`).

import { useStyle } from '../ui/foundation.ts';

/** A link a page resolved: `spa` routes within the page, `external` opens a new tab. */
export interface MarkdownLink {
  kind: string;
  href: string;
}

/** A clickable entity or channel mention rendered inside Markdown. */
export interface MarkdownEntityMention {
  kind: 'plan' | 'tool' | 'widget' | 'worktree' | 'channel';
  id: string;
  token: string;
  href: string;
}

export interface MarkdownOptions<Link extends MarkdownLink = MarkdownLink> {
  /** The page's own reading of a link, tried first. */
  resolveLink?: (raw: string) => Link | null | undefined;
  onMentionClick?: (handle: string) => unknown;
  /** Optional custom handler for typed entity/channel mentions (`@plan:…`, `#room`). */
  onEntityClick?: (entity: MarkdownEntityMention) => unknown;
  /** Follows a `spa` link instead of the browser. */
  onNavigate?: (resolved: Link) => unknown;
  /** Headings two levels smaller. */
  compact?: boolean;
}

const entityMentionHref = (kind: MarkdownEntityMention['kind'], id: string): string => {
  switch (kind) {
    case 'plan': return `#/plans/${encodeURIComponent(id)}`;
    case 'tool': return `#/tools/${encodeURIComponent(id)}`;
    case 'widget': return `#/widgets/${encodeURIComponent(id)}`;
    case 'worktree': return `#/worktrees?branch=${encodeURIComponent(id)}`;
    case 'channel': return `#/chat/${encodeURIComponent(id)}`;
  }
};

const safeUrl = (
  raw: unknown,
  resolveLink: ((raw: string) => MarkdownLink | null | undefined) | undefined,
): MarkdownLink | null => {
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

/**
 * Render inline markdown tokens (code, bold, italic, strike, links, entity/channel pills, @mentions)
 * into a DocumentFragment.
 */
export function renderInlineMarkdown<Link extends MarkdownLink = MarkdownLink>(
  text: unknown,
  { resolveLink, onMentionClick, onEntityClick, onNavigate }: MarkdownOptions<Link> = {},
): DocumentFragment {
  const frag = document.createDocumentFragment();
  const src = String(text ?? '');
  const appendEntityPill = (kind: MarkdownEntityMention['kind'], id: string, token: string): void => {
    const rawHref = entityMentionHref(kind, id);
    const resolved = safeUrl(rawHref, resolveLink);
    const href = resolved?.href ?? rawHref;
    const a = document.createElement('a');
    a.href = href;
    a.className = `md-mention md-mention-entity md-mention-${kind}`;
    a.dataset.entityKind = kind;
    a.dataset.entityId = id;
    a.textContent = token;
    a.addEventListener('click', ev => {
      if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
      if (typeof onEntityClick === 'function') {
        ev.preventDefault();
        onEntityClick({ kind, id, token, href });
      } else if (typeof onNavigate === 'function' && resolved && resolved.kind === 'spa') {
        ev.preventDefault();
        onNavigate(resolved as Link);
      }
    });
    frag.append(a);
  };
  // Ordered token regex: inline code, markdown link, bare URL, bold, strike, italic,
  // typed entity mention (@plan:slug, @tool:id, @widget:id, @worktree:branch), @handle, #channel.
  const tokenRe = /`([^`\n]+)`|\[([^\]]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>()]+)|\*\*([^*\n]+)\*\*|~~([^~\n]+)~~|\*([^*\n]+)\*|(?<=^|[\s([{"'])@(plan|tool|widget|worktree):([A-Za-z0-9_-](?:[A-Za-z0-9._/-]{0,126}[A-Za-z0-9_-])?)|(?<=^|[\s([{"'])@([a-z][a-z0-9_-]{1,31})\b(?!:)|(?<=^|[\s([{"'])#([a-z][a-z0-9_-]{1,63})\b(?![:/])/gu;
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
            onNavigate(resolved as Link); // a `spa` link of the page's router, or of its form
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
      strong.append(renderInlineMarkdown(m[5], { resolveLink, onMentionClick, onEntityClick, onNavigate }));
      frag.append(strong);
    } else if (m[6] !== undefined) {
      const del = document.createElement('del');
      del.textContent = m[6];
      frag.append(del);
    } else if (m[7] !== undefined) {
      const em = document.createElement('em');
      em.textContent = m[7];
      frag.append(em);
    } else if (m[8] !== undefined && m[9] !== undefined) {
      const kind = m[8] as 'plan' | 'tool' | 'widget' | 'worktree';
      appendEntityPill(kind, m[9], `@${kind}:${m[9]}`);
    } else if (m[10] !== undefined) {
      const handle = m[10].toLowerCase();
      const pill = onMentionClick ? document.createElement('button') : document.createElement('span');
      if (pill instanceof HTMLButtonElement) pill.type = 'button';
      pill.className = 'md-mention';
      pill.dataset.handle = handle;
      pill.textContent = `@${handle}`;
      if (onMentionClick) pill.addEventListener('click', () => onMentionClick(handle));
      frag.append(pill);
    } else if (m[11] !== undefined) {
      const channel = m[11].toLowerCase();
      appendEntityPill('channel', channel, `#${channel}`);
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
export function renderMarkdown<Link extends MarkdownLink = MarkdownLink>(
  source: unknown,
  options: MarkdownOptions<Link> = {},
): DocumentFragment {
  useStyle('md-style', MARKDOWN_STYLE);
  const frag = document.createDocumentFragment();
  const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (!line.trim()) { i++; continue; }

    // Fenced code block
    const fence = /^```([A-Za-z0-9_+-]*)\s*$/.exec(line.trim());
    if (fence) {
      const lang = fence[1] || '';
      const buf: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test((lines[i] ?? '').trim())) {
        buf.push(lines[i] ?? '');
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
      const level = Math.min(6, Math.max(1, (heading[1] ?? '#').length));
      const h = document.createElement(`h${options.compact ? Math.min(6, level + 2) : level}`);
      h.className = 'md-h';
      h.append(renderInlineMarkdown((heading[2] ?? '').trim(), options));
      frag.append(h);
      i++;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i] ?? '')) {
        quoteLines.push((lines[i] ?? '').replace(/^\s*>\s?/, ''));
        i++;
      }
      const bq = document.createElement('blockquote');
      bq.className = 'md-quote';
      bq.append(renderMarkdown(quoteLines.join('\n'), options));
      frag.append(bq);
      continue;
    }

    // Pipe table
    const nextLine = lines[i + 1];
    if (line.includes('|') && nextLine !== undefined && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(nextLine)) {
      const splitRow = (row: string): string[] => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
      const headers = splitRow(line);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length) {
        const rowLine = lines[i] ?? '';
        if (!rowLine.includes('|') || !rowLine.trim()) break;
        bodyRows.push(splitRow(rowLine));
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
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i] ?? '')) {
        const body = (lines[i] ?? '').replace(/^\s*[-*+]\s+/, '');
        const li = document.createElement('li');
        const task = /^\[( |x|X)\]\s+(.*)$/.exec(body);
        if (task) {
          li.className = 'md-task';
          const checked = (task[1] ?? '').toLowerCase() === 'x';
          li.dataset.done = String(checked);
          const box = document.createElement('span');
          box.className = 'md-check';
          box.textContent = checked ? '✓' : '';
          box.setAttribute('aria-hidden', 'true');
          const txt = document.createElement('span');
          txt.append(renderInlineMarkdown(task[2] ?? '', options));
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
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i] ?? '')) {
        const li = document.createElement('li');
        li.append(renderInlineMarkdown((lines[i] ?? '').replace(/^\s*\d+\.\s+/, ''), options));
        ol.append(li);
        i++;
      }
      frag.append(ol);
      continue;
    }

    // Paragraph (join contiguous plain lines)
    const para: string[] = [];
    while (i < lines.length) {
      const current = lines[i] ?? '';
      const trimmed = current.trim();
      if (
        !trimmed
        || /^```/.test(trimmed)
        || /^#{1,6}\s+/.test(trimmed)
        || /^\s*>\s?/.test(current)
        || /^\s*[-*+]\s+/.test(current)
        || /^\s*\d+\.\s+/.test(current)
        || /^(?:---+|\*\*\*+|___+)\s*$/.test(trimmed)
      ) break;
      para.push(current);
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
.md-h{margin:.9em 0 .4em;line-height:1.25;letter-spacing:-.015em;font-weight:650}.md-h:first-child{margin-top:0}
.md-code{font-family:var(--ds-mono);font-size:.86em;padding:1px 5px;border-radius:5px;background:color-mix(in srgb,currentColor 8%,transparent)}
.md-pre-wrap{position:relative;margin:.6em 0}
.md-pre-lang{position:absolute;top:6px;right:10px;font-size:.68rem;font-weight:700;text-transform:uppercase;letter-spacing:.06em;opacity:.6;font-family:var(--ds-mono)}
.md-pre-wrap pre{margin:0;padding:12px 14px;border-radius:10px;overflow-x:auto;background:var(--ds-surface-2);border:0;font:12.5px/1.5 var(--ds-mono)}
.md-quote{margin:.6em 0;padding:8px 14px;box-shadow:inset 2px 0 0 var(--ds-accent);background:var(--ds-surface-2);border-radius:var(--ds-r-sm)}
.md-list{margin:.4em 0 .6em;padding-left:1.35em;display:grid;gap:4px}.md-list:last-child{margin-bottom:0}
.md-task{list-style:none;margin-left:-1.35em;display:flex;align-items:flex-start;gap:8px}
.md-check{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;flex:none;margin-top:3px;border-radius:4px;border:1.5px solid var(--ds-line-strong);font-size:.7rem;font-weight:800}
.md-task[data-done=true] .md-check{background:var(--ds-accent);border-color:var(--ds-accent);color:var(--ds-on-accent)}
.md-task[data-done=true]>span:last-child{opacity:.72;text-decoration:line-through}
.md-table-wrap{overflow-x:auto;margin:.6em 0}
.md-table{width:100%;border-collapse:collapse;font-size:.88rem}
.md-table th,.md-table td{padding:7px 10px;border-bottom:1px solid var(--ds-line);text-align:left}
.md-table th{font-size:.8rem;font-weight:600;color:var(--ds-muted)}
.md-link{color:var(--ds-accent);text-decoration:underline;text-underline-offset:2px}
.md-link-deep{font-weight:600;padding:1px 6px;border-radius:6px;background:color-mix(in srgb,var(--ds-accent) 11%,transparent);text-decoration:none}
.md-link-deep:hover{background:color-mix(in srgb,var(--ds-accent) 20%,transparent)}
.md-mention{display:inline-flex;align-items:center;font:inherit;font-size:.88em;font-weight:700;padding:0 6px;border-radius:6px;background:color-mix(in srgb,var(--ds-accent) 14%,transparent);color:var(--ds-accent);border:0;cursor:pointer}
.md-mention-entity{text-decoration:none;transition:background .14s}
.md-mention-entity:hover{background:color-mix(in srgb,var(--ds-accent) 24%,transparent)}
`;
