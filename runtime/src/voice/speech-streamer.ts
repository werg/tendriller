// Speech-friendly incremental text chunker for streaming LLM output into PhononTTS / Web Speech.
// Converts Markdown into speakable prose and flushes natural phrases with low time-to-first-audio
// (first clause flushes fast, subsequent chunks align to sentence boundaries so PhononTTS
// synthesizes segment N+1 while segment N plays gaplessly).

const ABBREVIATIONS = /(?:^|[\s(])(?:mr|mrs|ms|dr|prof|sr|jr|st|vs|etc|fig|no|vol|eg|ie|e\.g|i\.e|al|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\.$/i;

export interface SpeechChunkerOptions {
  /** Minimum chars before flushing the very first sentence boundary (default 12). */
  firstSentenceMinChars?: number;
  /** Minimum chars before flushing the very first clause boundary for fast TTFA (default 42). */
  firstClauseMinChars?: number;
  /** Soft max chars for the very first chunk if no punctuation arrives (default 110). */
  firstSoftMaxChars?: number;
  /** Minimum chars before flushing subsequent sentence boundaries (default 24). */
  sentenceMinChars?: number;
  /** Minimum chars before flushing subsequent clause boundaries (default 130). */
  clauseMinChars?: number;
  /** Soft max chars for subsequent chunks (default 220). */
  softMaxChars?: number;
}

/**
 * Clean Markdown syntax into natural spoken text.
 * Strips formatting markers, turns `[label](url)` into `label`, drops raw URLs,
 * and replaces fenced code blocks with a brief spoken cue.
 */
export function sanitizeForSpeech(raw: string): string {
  if (!raw) return "";
  let text = raw
    // Replace completed fenced code blocks with a concise spoken cue.
    .replace(/```[^\n]*\n[\s\S]*?```/g, " I've included a code snippet. ")
    // Markdown links & images: keep readable label, drop URL.
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, (_m, alt: string) => alt.trim() ? ` ${alt.trim()} ` : " ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    // Inline code: speak the identifier without backticks.
    .replace(/`([^`\n]+)`/g, "$1")
    // Headings, blockquotes, list bullets, horizontal rules.
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]*>[ \t]?/gm, "")
    .replace(/^[ \t]*(?:[-*+•]|\d+[.)])[ \t]+/gm, "")
    .replace(/^[ \t]*(?:---+|___+|\*\*\*+)[ \t]*$/gm, " ")
    // Bold / italic / strikethrough markers.
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/~~(.*?)~~/g, "$1")
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s).,!?;:])/g, "$1$2")
    .replace(/(^|[\s(])_([^_\n]+)_(?=$|[\s).,!?;:])/g, "$1$2")
    // Raw URLs are painful when read aloud character by character.
    .replace(/\bhttps?:\/\/\S+/gi, "a link")
    // Table pipes -> natural pause.
    .replace(/\|/g, ", ")
    // Collapse whitespace while preserving paragraph breaks as sentence stops.
    .replace(/\r\n?/g, "\n")
    .replace(/\n{2,}/g, ". ")
    .replace(/\n/g, " ")
    .replace(/[ \t]{2,}/g, " ")
    // Avoid doubled punctuation introduced by paragraph collapse.
    .replace(/([.!?])\s*\./g, "$1")
    .trim();

  // Strip lingering stray markdown markers at chunk edges.
  text = text.replace(/^[#*_~`>\s]+/, "").trim();
  return text;
}

/** Find a clean split point inside `buffer` at or before `maxLen`, preferring sentence > clause > word. */
function findBoundary(
  buffer: string,
  sentenceMin: number,
  clauseMin: number,
  softMax: number,
): number {
  const len = buffer.length;
  if (len < sentenceMin) return -1;

  // 1. Look for a sentence boundary (. ! ? … or newline break) followed by whitespace.
  for (let i = sentenceMin - 1; i < len; i++) {
    const ch = buffer[i]!;
    if (ch === "\n") {
      // Paragraph break (\n\n) or line break after substantial text
      if (buffer[i + 1] === "\n" || i >= sentenceMin) {
        return i + 1;
      }
    }
    if (ch === "." || ch === "!" || ch === "?" || ch === "…" || ch === "。" || ch === "！" || ch === "？") {
      const next = buffer[i + 1];
      const isCjkStop = ch === "。" || ch === "！" || ch === "？";
      // Require trailing whitespace (or CJK stop) so we never split mid-decimal ("3.14") or URL ("foo.com")
      // while the next token is still streaming in.
      if (!isCjkStop && (!next || !/[\s"')\]}]/.test(next))) continue;
      if (ch === ".") {
        // Avoid decimals ("3.14") and numbered prefixes ("1.")
        const prev = i > 0 ? buffer[i - 1]! : "";
        if (/\d/.test(prev) && next && /\d/.test(next)) continue;
        // Avoid common abbreviations ("e.g.", "Dr.", "Mr.")
        const prefix = buffer.slice(Math.max(0, i - 12), i + 1);
        if (ABBREVIATIONS.test(prefix)) continue;
      }
      // Advance past closing quotes/parens right after punctuation.
      let end = i + 1;
      while (end < len && /["')\]}]/.test(buffer[end]!)) end++;
      return end;
    }
  }

  // 2. Look for a clause boundary (, ; : — –) once past clauseMin.
  if (len >= clauseMin) {
    for (let i = Math.min(len - 1, softMax); i >= clauseMin; i--) {
      const ch = buffer[i]!;
      if (ch === "," || ch === ";" || ch === ":" || ch === "—" || ch === "–" || ch === "，" || ch === "；") {
        const next = buffer[i + 1];
        if (ch === "，" || ch === "；" || (next && /\s/.test(next))) {
          return i + 1;
        }
      }
    }
  }

  // 3. Soft maximum: break at the last whitespace before softMax so long run-on text still streams.
  if (len >= softMax) {
    const space = buffer.lastIndexOf(" ", softMax);
    if (space >= Math.floor(softMax * 0.5)) return space + 1;
    return softMax;
  }

  return -1;
}

/**
 * Stateful incremental chunker for streaming chat replies into TTS.
 * Supports both delta pushes (`pushDelta`) and full-text snapshots (`updateFullText`).
 */
export class SpeechTextChunker {
  private readonly firstSentenceMin: number;
  private readonly firstClauseMin: number;
  private readonly firstSoftMax: number;
  private readonly sentenceMin: number;
  private readonly clauseMin: number;
  private readonly softMax: number;

  private rawConsumed = 0;
  private rawSeen = "";
  private pending = "";
  private emittedCount = 0;
  private inCodeFence = false;
  private codeCueEmittedForFence = false;
  private spokenParts: string[] = [];
  private finished = false;

  constructor(options: SpeechChunkerOptions = {}) {
    this.firstSentenceMin = Math.max(4, options.firstSentenceMinChars ?? 12);
    this.firstClauseMin = Math.max(16, options.firstClauseMinChars ?? 42);
    this.firstSoftMax = Math.max(40, options.firstSoftMaxChars ?? 110);
    this.sentenceMin = Math.max(8, options.sentenceMinChars ?? 24);
    this.clauseMin = Math.max(40, options.clauseMinChars ?? 130);
    this.softMax = Math.max(80, options.softMaxChars ?? 220);
  }

  /** Number of spoken chunks emitted so far. */
  get chunkCount(): number { return this.emittedCount; }

  /** Concatenation of all sanitized spoken text emitted so far. */
  get spokenText(): string { return this.spokenParts.join(" ").trim(); }

  /** Total raw input characters ingested so far. */
  get rawLength(): number { return this.rawSeen.length; }

  /** Append a streaming text delta and return zero or more ready-to-speak chunks. */
  pushDelta(delta: string): string[] {
    if (this.finished || !delta) return [];
    this.rawSeen += delta;
    this.pending += delta;
    return this.drain(false);
  }

  /**
   * Feed a full accumulated snapshot (e.g. from `agent/stream` frames).
   * Automatically extracts the newly appended suffix; ignores shrinking/duplicate frames.
   */
  updateFullText(fullText: string): string[] {
    if (this.finished || !fullText) return [];
    if (fullText.length <= this.rawConsumed) return [];
    if (this.rawSeen && fullText.startsWith(this.rawSeen)) {
      const delta = fullText.slice(this.rawSeen.length);
      return delta ? this.pushDelta(delta) : [];
    }
    // If an earlier prefix was slightly rewritten (rare), advance from common prefix.
    let common = 0;
    const maxCommon = Math.min(this.rawSeen.length, fullText.length);
    while (common < maxCommon && this.rawSeen.charCodeAt(common) === fullText.charCodeAt(common)) {
      common++;
    }
    if (common < this.rawConsumed) {
      // Already spoke past the divergence point: only append characters beyond what was consumed.
      const tail = fullText.slice(this.rawConsumed);
      this.rawSeen = fullText;
      this.pending = tail;
      return this.drain(false);
    }
    const delta = fullText.slice(this.rawSeen.length);
    this.rawSeen = fullText;
    if (delta) this.pending += delta;
    return this.drain(false);
  }

  /** Flush any remaining buffered text when the stream ends. */
  finish(): string[] {
    if (this.finished) return [];
    this.finished = true;
    return this.drain(true);
  }

  reset(): void {
    this.rawConsumed = 0;
    this.rawSeen = "";
    this.pending = "";
    this.emittedCount = 0;
    this.inCodeFence = false;
    this.codeCueEmittedForFence = false;
    this.spokenParts = [];
    this.finished = false;
  }

  private drain(flushAll: boolean): string[] {
    const out: string[] = [];

    for (;;) {
      // Handle fenced code blocks incrementally so raw code is never read aloud.
      if (this.inCodeFence) {
        const closeIdx = this.pending.indexOf("```");
        if (closeIdx < 0) {
          if (flushAll) {
            this.rawConsumed += this.pending.length;
            this.pending = "";
            this.inCodeFence = false;
          }
          break;
        }
        this.rawConsumed += closeIdx + 3;
        this.pending = this.pending.slice(closeIdx + 3);
        this.inCodeFence = false;
        this.codeCueEmittedForFence = false;
        continue;
      }

      const fenceIdx = this.pending.indexOf("```");
      if (fenceIdx >= 0) {
        const before = this.pending.slice(0, fenceIdx);
        this.rawConsumed += fenceIdx + 3;
        this.pending = this.pending.slice(fenceIdx + 3);
        this.inCodeFence = true;
        const cleanedBefore = sanitizeForSpeech(before);
        if (cleanedBefore) {
          this.record(cleanedBefore, out);
        }
        if (!this.codeCueEmittedForFence) {
          this.codeCueEmittedForFence = true;
          this.record("I've included a code snippet.", out);
        }
        continue;
      }

      // Hold back if trailing characters might be starting a code fence (` or ``) or incomplete markdown link.
      if (!flushAll) {
        if (/`{1,2}$/.test(this.pending)) break;
        const lastOpenBracket = this.pending.lastIndexOf("[");
        const lastCloseParen = this.pending.lastIndexOf(")");
        if (lastOpenBracket > lastCloseParen && this.pending.length - lastOpenBracket < 160) {
          // Wait briefly for the markdown link `[label](url)` to close if it's near the tail.
          const prefixBeforeLink = this.pending.slice(0, lastOpenBracket);
          const boundaryInPrefix = this.findNextSplit(prefixBeforeLink);
          if (boundaryInPrefix <= 0) break;
          const rawSlice = this.pending.slice(0, boundaryInPrefix);
          this.rawConsumed += rawSlice.length;
          this.pending = this.pending.slice(boundaryInPrefix);
          const cleaned = sanitizeForSpeech(rawSlice);
          if (cleaned) this.record(cleaned, out);
          continue;
        }
      }

      if (flushAll) {
        const rawSlice = this.pending;
        this.rawConsumed += rawSlice.length;
        this.pending = "";
        const cleaned = sanitizeForSpeech(rawSlice);
        if (cleaned) this.record(cleaned, out);
        break;
      }

      const splitAt = this.findNextSplit(this.pending);
      if (splitAt <= 0) break;
      const rawSlice = this.pending.slice(0, splitAt);
      this.rawConsumed += rawSlice.length;
      this.pending = this.pending.slice(splitAt);
      const cleaned = sanitizeForSpeech(rawSlice);
      if (cleaned) this.record(cleaned, out);
    }

    return out;
  }

  private findNextSplit(text: string): number {
    const isFirst = this.emittedCount === 0;
    return findBoundary(
      text,
      isFirst ? this.firstSentenceMin : this.sentenceMin,
      isFirst ? this.firstClauseMin : this.clauseMin,
      isFirst ? this.firstSoftMax : this.softMax,
    );
  }

  private record(chunk: string, out: string[]): void {
    this.emittedCount++;
    this.spokenParts.push(chunk);
    out.push(chunk);
  }
}
