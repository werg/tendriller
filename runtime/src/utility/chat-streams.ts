// Unified streaming chat state manager for the Tendriller page chat.
//
// Coordinates:
//  1. Live ephemeral `agent/stream` frames (native agents, MCP/CLI bridges, custom bots)
//     with room filtering, delta + snapshot updates, monotonic sequence ordering, and TTL expiry.
//  2. Live in-tab streaming relays (`@cloud`, `@local`, Cloud Agents) with AbortController cancellation.
//  3. Progressive SpeechOutputStream bridging (streaming chat -> PhononTTS / Web Speech) so
//     spoken replies begin on the first arriving clause and never double-speak when the final
//     durable `agentMessage` commits.
//  4. Bilateral interruption (`interrupt` / `interruptAll`): stops speech, aborts relay SSE streams,
//     emits `agent/interrupt` on page signals so remote agents stop generating, and suppresses late
//     speech from the interrupted reply.

import type { RuntimeChatMessage, RuntimeChatStream } from "../../../contract/index.ts";
import type { SpeechOutputStream } from "../voice/types";

export const AGENT_STREAM_TOPIC = "agent/stream";
export const AGENT_INTERRUPT_TOPIC = "agent/interrupt";

const DEFAULT_STALE_MS = 22_000;
const INTERRUPTED_LINGER_MS = 3_500;
const MAX_STREAM_CHARS = 8_000;

export interface AgentStreamSignalPayload {
  readonly handle?: string;
  readonly text?: string;
  readonly delta?: string;
  readonly done?: boolean;
  readonly interrupted?: boolean;
  readonly status?: "streaming" | "thinking" | "interrupted";
  readonly room?: string;
  readonly messageAuthor?: string;
  readonly messageOperationId?: string;
  readonly seq?: number;
  readonly atMs?: number;
}

interface InternalStreamEntry {
  id: string;
  source: "signal" | "relay";
  senderHandle: string;
  room: string;
  replyTo?: string;
  messageAuthor?: string;
  text: string;
  status: "streaming" | "thinking" | "interrupted";
  seq: number;
  updatedAt: number;
  interruptible: boolean;
  abort?: AbortController;
  speechStream: SpeechOutputStream | null;
  speechOwned: boolean;
  lingerTimer?: ReturnType<typeof setTimeout>;
}

interface SpokenStreamRecord {
  replyTo?: string;
  senderHandle: string;
  rawText: string;
  spokenText: string;
  interrupted: boolean;
  at: number;
}

export interface ChatStreamControllerOptions {
  /** Current room name shown in the chat surface. */
  getRoom(): string;
  /** Whether spoken replies are currently enabled. */
  isAutoSpeak(): boolean;
  /** Whether speech output is currently actively speaking. */
  isSpeaking?(): boolean;
  /** Open a new progressive speech stream (returns null if voice isn't ready/unmuted yet). */
  openSpeechStream(): Promise<SpeechOutputStream | null> | SpeechOutputStream | null;
  /** Speak a complete non-streamed message (or read-aloud replay) through the unified voice adapter. */
  speakText?(text: string, options?: { immediate?: boolean }): Promise<boolean> | boolean;
  /** Optional hook to broadcast an `agent/interrupt` ephemeral signal to connected agents. */
  sendInterruptSignal?(payload: {
    readonly streamId?: string;
    readonly messageAuthor?: string;
    readonly messageOperationId?: string;
    readonly room: string;
    readonly reason: "user_speech" | "wake" | "user_stop";
    readonly spokenChars: number;
    readonly atMs: number;
  }): Promise<unknown> | void;
  /** Called whenever the visible list of streams changes. */
  onChange(streams: readonly RuntimeChatStream[]): void;
  /** Stale stream timeout in ms (default 22s). */
  staleMs?: number;
  /** Clock function (injectable for deterministic tests). */
  now?: () => number;
}

export interface LocalRelayStreamHandle {
  readonly id: string;
  readonly signal: AbortSignal;
  pushDelta(delta: string): void;
  setText(fullText: string): void;
  setStatus(status: "streaming" | "thinking", labelText?: string): void;
  finish(finalText?: string): void;
  interrupt(reason?: "user_speech" | "wake" | "user_stop"): void;
  fail(): void;
}

export class ChatStreamController {
  private readonly entries = new Map<string, InternalStreamEntry>();
  private readonly recentSpoken: SpokenStreamRecord[] = [];
  private readonly interruptedReplies = new Set<string>();
  private readonly pendingSpeechQueue: string[] = [];
  private pumpingSpeech = false;
  private readonly opts: ChatStreamControllerOptions;
  private readonly staleMs: number;
  private readonly now: () => number;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private speechOpenInflight = new Map<string, Promise<void>>();
  private disposed = false;

  constructor(opts: ChatStreamControllerOptions) {
    this.opts = opts;
    this.staleMs = opts.staleMs ?? DEFAULT_STALE_MS;
    this.now = opts.now ?? (() => Date.now());
  }

  /** Snapshot of visible streams in the current room. */
  snapshot(room = this.opts.getRoom()): RuntimeChatStream[] {
    const out: RuntimeChatStream[] = [];
    for (const entry of this.entries.values()) {
      if (entry.room !== room) continue;
      if (!entry.text.trim() && entry.status !== "thinking" && entry.status !== "interrupted") continue;
      out.push(Object.freeze({
        id: entry.id,
        senderHandle: entry.senderHandle,
        text: entry.text,
        room: entry.room,
        ...(entry.replyTo ? { replyTo: entry.replyTo } : {}),
        status: entry.status,
        updatedAt: entry.updatedAt,
        interruptible: entry.interruptible,
      }));
    }
    return out;
  }

  get hasActiveStreams(): boolean {
    for (const entry of this.entries.values()) {
      if (entry.status !== "interrupted") return true;
    }
    return false;
  }

  /** Handle an incoming `agent/stream` ephemeral signal frame. */
  handleSignalFrame(
    authorId: string,
    resolvedHandle: string,
    payload: AgentStreamSignalPayload | null | undefined,
  ): void {
    if (this.disposed || !payload || typeof payload !== "object") return;
    const room = typeof payload.room === "string" && payload.room.trim() ? payload.room.trim() : "main";
    const replyTo = typeof payload.messageOperationId === "string" && payload.messageOperationId.trim()
      ? payload.messageOperationId.trim()
      : undefined;
    const id = replyTo ? `sig:${authorId}:${replyTo}` : `sig:${authorId}`;
    const seq = typeof payload.seq === "number" && Number.isFinite(payload.seq) ? payload.seq : -1;

    // If this reply was already interrupted by the user, ignore trailing signal chunks until done.
    if (replyTo && this.interruptedReplies.has(replyTo)) {
      if (payload.done || payload.interrupted) {
        this.removeEntry(id, false);
      }
      return;
    }

    const existing = this.entries.get(id);
    if (existing && seq >= 0 && existing.seq >= 0 && seq < existing.seq) {
      // Ignore out-of-order older frame.
      return;
    }

    const incomingText = typeof payload.text === "string" ? payload.text : "";
    const incomingDelta = typeof payload.delta === "string" ? payload.delta : "";
    const nextText = (incomingDelta
      ? `${existing?.text ?? ""}${incomingDelta}`
      : incomingText || existing?.text || ""
    ).slice(0, MAX_STREAM_CHARS);

    if (payload.interrupted) {
      if (existing) {
        this.markInterrupted(existing, false);
      }
      return;
    }

    if (payload.done) {
      if (existing) {
        if (nextText && nextText !== existing.text) {
          existing.text = nextText;
          this.feedSpeech(existing, incomingDelta || undefined);
        }
        this.finalizeEntrySpeech(existing, false);
        this.removeEntry(id, true);
      } else if (nextText.trim() && this.opts.isAutoSpeak()) {
        // One-shot done:true stream frame with text (never preceded by partials): let durable message speak it unless none exists.
      }
      return;
    }

    const status = payload.status === "thinking"
      ? "thinking"
      : nextText.trim()
        ? "streaming"
        : "thinking";

    if (!nextText.trim() && status !== "thinking") {
      if (existing) {
        this.finalizeEntrySpeech(existing, false);
        this.removeEntry(id, true);
      }
      return;
    }

    const entry: InternalStreamEntry = existing ?? {
      id,
      source: "signal",
      senderHandle: resolvedHandle,
      room,
      replyTo,
      messageAuthor: typeof payload.messageAuthor === "string" ? payload.messageAuthor : undefined,
      text: "",
      status,
      seq,
      updatedAt: this.now(),
      interruptible: true,
      speechStream: null,
      speechOwned: false,
    };

    entry.senderHandle = resolvedHandle || entry.senderHandle;
    entry.room = room;
    if (replyTo) entry.replyTo = replyTo;
    if (seq >= 0) entry.seq = seq;
    entry.text = nextText;
    entry.status = status;
    entry.updatedAt = this.now();
    this.entries.set(id, entry);
    this.ensureSweep();

    if (nextText.trim() && room === this.opts.getRoom()) {
      this.feedSpeech(entry, incomingDelta || undefined);
    }
    this.emit();
  }

  /**
   * Start a local in-tab streaming relay (e.g. `@cloud` or `@local` SSE stream).
   * Returns a handle to push deltas/status, finish, or abort.
   */
  beginRelayStream(options: {
    requestId: string;
    senderHandle: string;
    room?: string;
    replyTo?: string;
  }): LocalRelayStreamHandle {
    const id = `relay:${options.requestId}`;
    const room = options.room?.trim() || this.opts.getRoom();
    const abort = new AbortController();
    const entry: InternalStreamEntry = {
      id,
      source: "relay",
      senderHandle: options.senderHandle,
      room,
      replyTo: options.replyTo ?? options.requestId,
      text: "",
      status: "thinking",
      seq: 0,
      updatedAt: this.now(),
      interruptible: true,
      abort,
      speechStream: null,
      speechOwned: false,
    };
    this.entries.set(id, entry);
    this.ensureSweep();
    this.emit();

    return {
      id,
      signal: abort.signal,
      pushDelta: (delta: string) => {
        if (this.disposed || abort.signal.aborted || !delta) return;
        const cur = this.entries.get(id);
        if (!cur || cur.status === "interrupted") return;
        cur.text = (cur.text + delta).slice(0, MAX_STREAM_CHARS);
        cur.status = "streaming";
        cur.seq++;
        cur.updatedAt = this.now();
        if (cur.room === this.opts.getRoom()) this.feedSpeech(cur, delta);
        this.emit();
      },
      setText: (fullText: string) => {
        if (this.disposed || abort.signal.aborted) return;
        const cur = this.entries.get(id);
        if (!cur || cur.status === "interrupted") return;
        cur.text = fullText.slice(0, MAX_STREAM_CHARS);
        cur.status = cur.text.trim() ? "streaming" : "thinking";
        cur.seq++;
        cur.updatedAt = this.now();
        if (cur.text.trim() && cur.room === this.opts.getRoom()) this.feedSpeech(cur);
        this.emit();
      },
      setStatus: (status, labelText) => {
        if (this.disposed || abort.signal.aborted) return;
        const cur = this.entries.get(id);
        if (!cur || cur.status === "interrupted") return;
        cur.status = status;
        if (labelText !== undefined && !cur.text) cur.text = labelText;
        cur.updatedAt = this.now();
        this.emit();
      },
      finish: (finalText?: string) => {
        const cur = this.entries.get(id);
        if (!cur) return;
        if (typeof finalText === "string" && finalText.trim() && finalText.length > cur.text.length) {
          cur.text = finalText.slice(0, MAX_STREAM_CHARS);
          if (cur.room === this.opts.getRoom()) this.feedSpeech(cur);
        }
        this.finalizeEntrySpeech(cur, false);
        this.removeEntry(id, true);
      },
      interrupt: (reason = "user_stop") => {
        this.interrupt(id, reason);
      },
      fail: () => {
        const cur = this.entries.get(id);
        if (!cur) return;
        cur.speechStream?.abort();
        cur.speechStream = null;
        this.removeEntry(id, true);
      },
    };
  }

  /** Interrupt one stream by ID. Aborts relay requests, stops speech, and emits `agent/interrupt`. */
  interrupt(streamId: string, reason: "user_speech" | "wake" | "user_stop" = "user_stop"): boolean {
    const entry = this.entries.get(streamId);
    if (!entry) return false;
    this.markInterrupted(entry, true, reason);
    return true;
  }

  /** Interrupt all active streams (e.g. when the user starts speaking over the assistant) and clear queued speech. */
  interruptAll(reason: "user_speech" | "wake" | "user_stop" = "user_speech"): number {
    this.pendingSpeechQueue.length = 0;
    let count = 0;
    for (const entry of [...this.entries.values()]) {
      if (entry.status === "interrupted") continue;
      this.markInterrupted(entry, true, reason);
      count++;
    }
    return count;
  }

  /** Clear any queued non-streamed spoken replies (e.g. when user mutes or clicks Stop). */
  clearSpeechQueue(): void {
    this.pendingSpeechQueue.length = 0;
  }

  /** Speak one message immediately (e.g. user clicked the Read Aloud button on a message). */
  speakNow(text: string): void {
    const trimmed = text.trim();
    if (!trimmed || this.disposed || !this.opts.speakText) return;
    this.pendingSpeechQueue.length = 0;
    void Promise.resolve(this.opts.speakText(trimmed, { immediate: true })).catch(() => {});
  }

  /**
   * Called when spoken output finishes naturally (`completed === true`).
   * Pumps the next queued non-streamed reply if one is waiting; returns true if another reply started.
   */
  onSpeechCompleted(): boolean {
    if (this.disposed || !this.opts.isAutoSpeak() || this.pendingSpeechQueue.length === 0) return false;
    this.pumpSpeechQueue();
    return true;
  }

  /**
   * Unified entry point when a new durable agent message arrives in the feed:
   * reconciles/closes any live stream bubble, prevents double-speaking, and queues
   * any unspoken reply (or unspoken final tail) onto the single speech pipeline.
   */
  handleDurableAgentMessage(
    msg: Pick<RuntimeChatMessage, "id" | "replyTo" | "senderHandle" | "text" | "role">,
    shouldSpeakIfUnseen: boolean,
  ): void {
    const reconciled = this.reconcileDurableMessage(msg);
    if (!shouldSpeakIfUnseen || !this.opts.isAutoSpeak() || !msg.text.trim()) return;
    if (!reconciled.alreadyHandledForSpeech) {
      this.pendingSpeechQueue.push(msg.text.trim());
      this.pumpSpeechQueue();
    } else if (reconciled.unspokenTail) {
      this.pendingSpeechQueue.push(reconciled.unspokenTail);
      this.pumpSpeechQueue();
    }
  }

  private pumpSpeechQueue(): void {
    if (this.disposed || this.pumpingSpeech || this.opts.isSpeaking?.() || this.pendingSpeechQueue.length === 0 || !this.opts.speakText) return;
    const next = this.pendingSpeechQueue.shift();
    if (!next) return;
    this.pumpingSpeech = true;
    void Promise.resolve(this.opts.speakText(next, { immediate: false })).then(ok => {
      if (!ok || this.disposed || !this.opts.isAutoSpeak()) this.pendingSpeechQueue.length = 0;
    }).catch(() => {
      this.pendingSpeechQueue.length = 0;
    }).finally(() => {
      this.pumpingSpeech = false;
      if (!this.disposed && !this.opts.isSpeaking?.() && this.pendingSpeechQueue.length > 0 && this.opts.isAutoSpeak()) {
        this.pumpSpeechQueue();
      }
    });
  }

  /**
   * Notify controller that durable messages arrived in the feed.
   * Removes any finished/matching stream bubble and returns whether `msg` was already
   * streamed to speech (or interrupted), preventing double-speaking!
   */
  reconcileDurableMessage(msg: Pick<RuntimeChatMessage, "id" | "replyTo" | "senderHandle" | "text" | "role">): {
    alreadyHandledForSpeech: boolean;
    unspokenTail: string;
  } {
    if (msg.role !== "agent") return { alreadyHandledForSpeech: false, unspokenTail: "" };
    const now = this.now();
    this.pruneRecentSpoken(now);

    // If a live stream matches this durable message's replyTo + sender, close the live stream bubble cleanly.
    for (const entry of [...this.entries.values()]) {
      const sameReply = Boolean(msg.replyTo && entry.replyTo && msg.replyTo === entry.replyTo);
      const sameHandle = !entry.senderHandle || !msg.senderHandle
        || entry.senderHandle.toLowerCase() === msg.senderHandle.toLowerCase();
      if (sameReply && sameHandle) {
        if (entry.status === "interrupted") {
          this.removeEntry(entry.id, true);
          return { alreadyHandledForSpeech: true, unspokenTail: "" };
        }
        const finalText = msg.text.trim();
        if (entry.speechStream && finalText.length > entry.text.length) {
          entry.text = finalText;
          entry.speechStream.update(finalText);
        }
        const hadSpeech = Boolean(entry.speechStream || entry.speechOwned);
        this.finalizeEntrySpeech(entry, false);
        this.removeEntry(entry.id, true);
        if (hadSpeech) return { alreadyHandledForSpeech: true, unspokenTail: "" };
      }
    }

    // Check if this reply was explicitly interrupted by user speech / stop.
    if (msg.replyTo && this.interruptedReplies.has(msg.replyTo)) {
      return { alreadyHandledForSpeech: true, unspokenTail: "" };
    }

    // Check recently completed spoken streams so we don't repeat text already spoken while streaming.
    const msgNorm = msg.text.trim();
    const hitIdx = this.recentSpoken.findIndex(rec => {
      if (msg.replyTo && rec.replyTo && msg.replyTo === rec.replyTo) return true;
      if (rec.senderHandle && msg.senderHandle && rec.senderHandle.toLowerCase() !== msg.senderHandle.toLowerCase()) return false;
      if (!rec.rawText) return false;
      return msgNorm === rec.rawText || msgNorm.startsWith(rec.rawText) || rec.rawText.startsWith(msgNorm);
    });
    if (hitIdx >= 0) {
      const rec = this.recentSpoken[hitIdx]!;
      this.recentSpoken.splice(hitIdx, 1);
      if (rec.interrupted) return { alreadyHandledForSpeech: true, unspokenTail: "" };
      // If the durable reply has a significant unspoken tail beyond what was streamed, return just the tail.
      if (msgNorm.startsWith(rec.rawText) && msgNorm.length - rec.rawText.length > 20) {
        return { alreadyHandledForSpeech: true, unspokenTail: msgNorm.slice(rec.rawText.length).trim() };
      }
      return { alreadyHandledForSpeech: true, unspokenTail: "" };
    }

    return { alreadyHandledForSpeech: false, unspokenTail: "" };
  }

  /** Notify controller when room switches so observers get the new room's streams. */
  notifyRoomChanged(): void {
    if (!this.disposed) this.emit();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.sweepTimer !== null) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    for (const entry of this.entries.values()) {
      if (entry.lingerTimer !== undefined) clearTimeout(entry.lingerTimer);
      entry.abort?.abort();
      entry.speechStream?.abort();
    }
    this.entries.clear();
    this.speechOpenInflight.clear();
    this.recentSpoken.length = 0;
    this.interruptedReplies.clear();
    this.pendingSpeechQueue.length = 0;
  }

  private feedSpeech(entry: InternalStreamEntry, delta?: string): void {
    if (this.disposed || !this.opts.isAutoSpeak()) return;
    if (entry.speechStream) {
      if (delta) entry.speechStream.push(delta);
      else entry.speechStream.update(entry.text);
      return;
    }
    if (entry.speechOwned || this.speechOpenInflight.has(entry.id)) return;
    entry.speechOwned = true;
    const task = Promise.resolve(this.opts.openSpeechStream()).then(stream => {
      this.speechOpenInflight.delete(entry.id);
      if (this.disposed || !stream) return;
      const live = this.entries.get(entry.id);
      if (!live || live.status === "interrupted" || !this.opts.isAutoSpeak()) {
        stream.abort();
        return;
      }
      live.speechStream = stream;
      if (live.text.trim()) stream.update(live.text);
    }).catch(() => {
      this.speechOpenInflight.delete(entry.id);
      entry.speechOwned = false;
    });
    this.speechOpenInflight.set(entry.id, task);
  }

  private finalizeEntrySpeech(entry: InternalStreamEntry, interrupted: boolean): void {
    const spokenText = entry.speechStream?.spokenText ?? "";
    const rawText = entry.text.trim();
    if (interrupted) {
      entry.speechStream?.abort();
    } else {
      entry.speechStream?.end();
    }
    entry.speechStream = null;
    if (rawText || spokenText || interrupted) {
      this.recentSpoken.push({
        replyTo: entry.replyTo,
        senderHandle: entry.senderHandle,
        rawText,
        spokenText,
        interrupted,
        at: this.now(),
      });
      if (this.recentSpoken.length > 24) this.recentSpoken.shift();
    }
  }

  private markInterrupted(
    entry: InternalStreamEntry,
    emitRemoteSignal: boolean,
    reason: "user_speech" | "wake" | "user_stop" = "user_stop",
  ): void {
    if (entry.replyTo) {
      this.interruptedReplies.add(entry.replyTo);
      if (this.interruptedReplies.size > 64) {
        const first = this.interruptedReplies.values().next().value;
        if (first) this.interruptedReplies.delete(first);
      }
    }
    const spokenChars = entry.speechStream?.spokenText.length ?? 0;
    this.finalizeEntrySpeech(entry, true);
    entry.abort?.abort(new DOMException(`Stream interrupted (${reason})`, "AbortError"));
    entry.status = "interrupted";
    entry.interruptible = false;
    entry.updatedAt = this.now();

    if (emitRemoteSignal && entry.source === "signal") {
      try {
        void Promise.resolve(this.opts.sendInterruptSignal?.({
          streamId: entry.id,
          ...(entry.replyTo ? { messageOperationId: entry.replyTo } : {}),
          ...(entry.messageAuthor ? { messageAuthor: entry.messageAuthor } : {}),
          room: entry.room,
          reason,
          spokenChars,
          atMs: this.now(),
        })).catch(() => {});
      } catch { /* best effort */ }
    }

    if (!entry.text.trim()) {
      this.removeEntry(entry.id, true);
      return;
    }

    if (entry.lingerTimer !== undefined) clearTimeout(entry.lingerTimer);
    entry.lingerTimer = setTimeout(() => {
      this.removeEntry(entry.id, true);
    }, INTERRUPTED_LINGER_MS);
    this.emit();
  }

  private removeEntry(id: string, emitChange: boolean): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    if (entry.lingerTimer !== undefined) clearTimeout(entry.lingerTimer);
    this.entries.delete(id);
    if (this.entries.size === 0 && this.sweepTimer !== null) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (emitChange && !this.disposed) this.emit();
  }

  private ensureSweep(): void {
    if (this.sweepTimer !== null || this.disposed) return;
    this.sweepTimer = setInterval(() => {
      if (this.disposed) return;
      const cutoff = this.now() - this.staleMs;
      let removed = false;
      for (const entry of [...this.entries.values()]) {
        if (entry.updatedAt < cutoff) {
          this.finalizeEntrySpeech(entry, entry.status === "interrupted");
          this.removeEntry(entry.id, false);
          removed = true;
        }
      }
      if (removed) this.emit();
    }, Math.min(5_000, Math.max(1_000, Math.floor(this.staleMs / 4))));
  }

  private pruneRecentSpoken(now: number): void {
    const cutoff = now - 60_000;
    while (this.recentSpoken.length > 0 && this.recentSpoken[0]!.at < cutoff) {
      this.recentSpoken.shift();
    }
  }

  private emit(): void {
    if (this.disposed) return;
    this.opts.onChange(this.snapshot());
  }
}
