import { btn, el, renderMentionText } from "./dom";

export const roomReactions = ["👍", "❤️", "😂", "🎉", "👀"] as const;

export const roomAgentTarget = (text: string): string | undefined => /^\s*@(cloud|local)(?:\s|$)/i.exec(text)?.[1]?.toLowerCase();

export function roomDay(timestamp: number | undefined): string {
  if (timestamp === undefined || !Number.isFinite(new Date(timestamp).getTime())) return "";
  return new Date(timestamp).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
}

export function roomExcerpt(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 100) || "Message";
}

export function proposalLocation(title: string, path?: string) {
  const fullPath = path || (title.startsWith("/") ? title : undefined);
  return { path: fullPath, title: fullPath?.split("/").filter(Boolean).at(-1) || title };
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

export function renderRoomText(container: HTMLElement, text: string): void {
  const fences = /^```([\w+.-]{0,40})[ \t]*\r?\n([\s\S]*?)^```[ \t]*\r?$/gm;
  let offset = 0;
  const appendText = (part: string) => {
    if (!part.trim()) return;
    const node = el("div", undefined, "room-message-text");
    renderMentionText(node, part);
    container.append(node);
  };
  for (const match of text.matchAll(fences)) {
    appendText(text.slice(offset, match.index));
    container.append(codeBlock(match[2]!.replace(/\r?\n$/, ""), match[1]));
    offset = match.index + match[0].length;
  }
  appendText(text.slice(offset));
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
