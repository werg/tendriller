import { btn, el } from "./dom";

/** The agent pipe's reactions (its reducer refuses any other emoji). */
export const roomReactions = ["👍", "❤️", "😂", "🎉", "👀", "✅", "🙏", "🚀"] as const;

export const roomAgentTarget = (text: string): string | undefined => /^\s*@(cloud|local)(?:\s|$)/i.exec(text)?.[1]?.toLowerCase();

export function roomDay(timestamp: number | undefined): string {
  if (timestamp === undefined || !Number.isFinite(new Date(timestamp).getTime())) return "";
  return new Date(timestamp).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
}

export function roomExcerpt(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 100) || "Message";
}

export function roomCopy(kind: "code" | "path", value: string) {
  const copy = btn(`Copy ${kind}`, "room-text-button");
  const feedback = el("span", undefined, "room-copy-status");
  feedback.setAttribute("role", "status");
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(value);
      feedback.textContent = "Copied";
    } catch { feedback.textContent = `Could not copy. Select the ${kind} to copy it.`; }
  });
  return { copy, feedback };
}

export function codeBlock(code: string, language = ""): HTMLElement {
  const block = el("div", undefined, "room-code");
  const toolbar = el("div", undefined, "room-code-toolbar");
  const { copy, feedback } = roomCopy("code", code);
  toolbar.append(el("span", language || "Code"), feedback, copy);
  const pre = el("pre");
  pre.tabIndex = 0;
  pre.append(el("code", code));
  block.append(toolbar, pre);
  return block;
}

function appendPlain(parent: HTMLElement, text: string): void {
  if (!text) return;
  if (typeof document.createTextNode === "function") parent.append(document.createTextNode(text));
  else parent.append(el("span", text));
}

function safeChatHref(raw: string): { href: string; external: boolean } | null {
  const value = String(raw ?? "").trim();
  if (!value) return null;
  if (value.startsWith("#/") || /^#~[a-z0-9][a-z0-9_-]{0,47}(?:\/.*)?$/u.test(value)) {
    return { href: value, external: false };
  }
  if (/^~[a-z0-9][a-z0-9_-]{0,47}(?:\/.*)?$/u.test(value)) {
    return { href: value, external: false };
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return { href: parsed.href, external: true };
    }
  } catch { /* unsafe or relative */ }
  return null;
}

/** Render inline Markdown (`code`, **bold**, *italic*, ~~strike~~, links, bare URLs, @mentions) with zero innerHTML. */
export function renderInlineMarkdown(container: HTMLElement, text: string, depth = 0): void {
  if (!text) return;
  if (depth > 4) { appendPlain(container, text); return; }
  const tokenRe = /`([^`\n]+)`|\[([^\]]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>()]+)|\*\*([^*\n]+?)\*\*|~~([^~\n]+?)~~|\*(?!\s)([^*\n]+?)(?<!\s)\*|(?<=^|[\s([{"'])_(?!\s)([^_\n]+?)(?<!\s)_(?=$|[\s)\]}"'.,!?;:])|(?<=^|[\s([{"'])(@[a-z][a-z0-9_-]{1,31}|@all)\b/giu;
  let last = 0;
  for (const m of text.matchAll(tokenRe)) {
    const index = m.index ?? 0;
    if (index > last) appendPlain(container, text.slice(last, index));
    if (m[1] !== undefined) {
      container.append(el("code", m[1], "chat-md-code"));
    } else if (m[2] !== undefined && m[3] !== undefined) {
      const safe = safeChatHref(m[3]);
      if (safe) {
        const a = el("a", undefined, "chat-md-link");
        a.href = safe.href;
        if (safe.external) { a.target = "_blank"; a.rel = "noopener noreferrer"; }
        renderInlineMarkdown(a, m[2], depth + 1);
        container.append(a);
      } else {
        renderInlineMarkdown(container, m[2], depth + 1);
      }
    } else if (m[4] !== undefined) {
      let url = m[4];
      let trail = "";
      while (/[.,;:!?]$/.test(url)) { trail = url.slice(-1) + trail; url = url.slice(0, -1); }
      const safe = safeChatHref(url);
      if (safe) {
        const a = el("a", url, "chat-md-link");
        a.href = safe.href;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        container.append(a);
      } else {
        appendPlain(container, url);
      }
      if (trail) appendPlain(container, trail);
    } else if (m[5] !== undefined) {
      const strong = el("strong");
      renderInlineMarkdown(strong, m[5], depth + 1);
      container.append(strong);
    } else if (m[6] !== undefined) {
      const del = el("del");
      renderInlineMarkdown(del, m[6], depth + 1);
      container.append(del);
    } else if (m[7] !== undefined || m[8] !== undefined) {
      const em = el("em");
      renderInlineMarkdown(em, m[7] ?? m[8]!, depth + 1);
      container.append(em);
    } else if (m[9] !== undefined) {
      container.append(el("span", m[9], "mention-pill"));
    }
    last = index + m[0].length;
  }
  if (last < text.length) appendPlain(container, text.slice(last));
}

const UL_ITEM = /^[ \t]*(?:[-*•])[ \t]+(.+)$/u;
const OL_ITEM = /^[ \t]*(\d+)\.[ \t]+(.+)$/u;
const HEADING = /^[ \t]*(#{1,6})[ \t]+(.+)$/u;
const HR_LINE = /^[ \t]*(?:---+|\*\*\*+|___+)[ \t]*$/u;
const QUOTE_LINE = /^[ \t]*>[ \t]?(.*)$/u;
const FENCE_OPEN = /^[ \t]*```([\w+.-]{0,40})[ \t]*$/u;
const FENCE_CLOSE = /^[ \t]*```[ \t]*$/u;
const TABLE_SEP = /^[ \t]*\|?[\s:-]+\|[\s|:-]*$/u;

function renderMarkdownBlocks(container: HTMLElement, text: string): void {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  const isBlockStart = (idx: number): boolean => {
    const l = lines[idx] ?? "";
    if (!l.trim()) return true;
    if (FENCE_OPEN.test(l) || HEADING.test(l) || HR_LINE.test(l) || QUOTE_LINE.test(l) || UL_ITEM.test(l) || OL_ITEM.test(l)) return true;
    if (l.includes("|") && idx + 1 < lines.length && TABLE_SEP.test(lines[idx + 1]!)) return true;
    return false;
  };
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) { i++; continue; }

    const fence = FENCE_OPEN.exec(line);
    if (fence) {
      const lang = fence[1] ?? "";
      const buf: string[] = [];
      i++;
      while (i < lines.length && !FENCE_CLOSE.test(lines[i]!)) { buf.push(lines[i]!); i++; }
      if (i < lines.length) i++;
      container.append(codeBlock(buf.join("\n"), lang));
      continue;
    }

    if (HR_LINE.test(line)) {
      container.append(el("hr", undefined, "chat-md-hr"));
      i++;
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      const level = Math.min(6, Math.max(1, heading[1]!.length));
      const h = el("div", undefined, `chat-md-h chat-md-h${level}`);
      h.setAttribute("role", "heading");
      h.setAttribute("aria-level", String(Math.min(6, level + 2)));
      renderInlineMarkdown(h, heading[2]!.trim());
      container.append(h);
      i++;
      continue;
    }

    if (QUOTE_LINE.test(line)) {
      const qLines: string[] = [];
      while (i < lines.length && QUOTE_LINE.test(lines[i]!)) {
        qLines.push(QUOTE_LINE.exec(lines[i]!)![1] ?? "");
        i++;
      }
      const bq = el("blockquote", undefined, "chat-md-quote");
      renderMarkdownBlocks(bq, qLines.join("\n"));
      container.append(bq);
      continue;
    }

    if (line.includes("|") && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]!)) {
      const splitRow = (row: string) => row.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(c => c.trim());
      const headers = splitRow(line);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && lines[i]!.trim() && lines[i]!.includes("|")) {
        bodyRows.push(splitRow(lines[i]!));
        i++;
      }
      const wrap = el("div", undefined, "chat-md-table-wrap");
      const table = el("table", undefined, "chat-md-table");
      const thead = el("thead");
      const trH = el("tr");
      for (const cell of headers) {
        const th = el("th");
        renderInlineMarkdown(th, cell);
        trH.append(th);
      }
      thead.append(trH);
      table.append(thead);
      if (bodyRows.length) {
        const tbody = el("tbody");
        for (const row of bodyRows) {
          const tr = el("tr");
          for (let c = 0; c < headers.length; c++) {
            const td = el("td");
            renderInlineMarkdown(td, row[c] ?? "");
            tr.append(td);
          }
          tbody.append(tr);
        }
        table.append(tbody);
      }
      wrap.append(table);
      container.append(wrap);
      continue;
    }

    if (UL_ITEM.test(line)) {
      const ul = el("ul", undefined, "chat-md-list");
      while (i < lines.length && UL_ITEM.test(lines[i]!)) {
        const content = UL_ITEM.exec(lines[i]!)![1]!;
        const li = el("li");
        const task = /^\[( |x|X)\]\s+(.*)$/u.exec(content);
        if (task) {
          li.className = "chat-md-task";
          li.append(el("span", task[1] !== " " ? "☑" : "☐", "chat-md-check"));
          renderInlineMarkdown(li, task[2]!);
        } else {
          renderInlineMarkdown(li, content);
        }
        ul.append(li);
        i++;
      }
      container.append(ul);
      continue;
    }

    if (OL_ITEM.test(line)) {
      const ol = el("ol", undefined, "chat-md-list");
      while (i < lines.length && OL_ITEM.test(lines[i]!)) {
        const li = el("li");
        renderInlineMarkdown(li, OL_ITEM.exec(lines[i]!)![2]!);
        ol.append(li);
        i++;
      }
      container.append(ol);
      continue;
    }

    const paraLines: string[] = [];
    while (i < lines.length && !isBlockStart(i)) {
      paraLines.push(lines[i]!);
      i++;
    }
    if (paraLines.length) {
      const p = el("p", undefined, "chat-md-p");
      for (let j = 0; j < paraLines.length; j++) {
        if (j > 0) p.append(el("br"));
        renderInlineMarkdown(p, paraLines[j]!);
      }
      container.append(p);
    }
  }
}

export function renderRoomText(container: HTMLElement, text: string): void {
  const root = el("div", undefined, "room-message-text chat-md");
  renderMarkdownBlocks(root, String(text ?? ""));
  container.append(root);
}

// Replies are ordered by the provider. Ignore missing or forward links so a
// truncated history still has a finite, navigable root for every message.
export function roomThreads(messages: readonly {id:string; replyTo?:string}[]) {
  const roots = new Map<string,string>();
  const counts = new Map<string,number>();
  for (const msg of messages) {
    const root = (msg.replyTo && roots.get(msg.replyTo)) || msg.id;
    roots.set(msg.id, root);
    if (root !== msg.id) counts.set(root, (counts.get(root) ?? 0) + 1);
  }
  return { roots, counts };
}

export function addressedDraft(text: string, target: "cloud" | "local" | null) {
  return target && !roomAgentTarget(text) ? `@${target} ${text}` : text;
}
