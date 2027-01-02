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
  /** "silent": the voice could not open, or an earlier part of this reply was already spoken and closed. */
  speech: "none" | "opening" | "open" | "silent";
  /** Set when the reply finishes while its voice is still opening. */
  spokenRecord?: SpokenStreamRecord;
  lingerTimer?: ReturnType<typeof setTimeout>;
}

interface SpokenStreamRecord {
  replyTo?: string;
  senderHandle: string;
  rawText: string;
  interrupted: boolean;
  at: number;
}

export interface ChatStreamControllerOptions {
  /** Current room name shown in the chat surface. */
  getRoom(): string;
  /** Whether the message a reply answers was written by the person here. Absent: every reply is theirs to stop. */
  isOwnMessage?(author: string): boolean;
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
  setStatus(status: "streaming" | "thinking"): void;
  finish(finalText?: string): void;
  interrupt(reason?: "user_speech" | "wake" | "user_stop"): void;
  fail(): void;
}

export class ChatStreamController {
  private readonly entries = new Map<string, InternalStreamEntry>();
  private readonly recentSpoken: SpokenStreamRecord[] = [];
  /** Reply (or author, when a stream names no message) -> the last frame number before the interruption. */
  private readonly interruptedReplies = new Map<string, number>();
  private readonly pendingSpeechQueue: string[] = [];
  private pumpingSpeech = false;
  private readonly opts: ChatStreamControllerOptions;
  private readonly staleMs: number;
  private readonly now: () => number;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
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

  /** Whether `interruptAll` has anything to stop. */
  get hasActiveStreams(): boolean {
    for (const entry of this.entries.values()) {
      if (this.interruptible(entry) && (this.isOwn(entry) || entry.speech === "open" || entry.speech === "opening")) return true;
    }
    return false;
  }

  /** What the person can hear or see here: replies in the open room, or still being spoken from another one. */
  private interruptible(entry: InternalStreamEntry): boolean {
    return entry.status !== "interrupted" && (entry.room === this.opts.getRoom() || entry.speechStream !== null);
  }

  /** A reply to somebody else in the room is theirs: talking over it silences it here and lets it go on for them. */
  private isOwn(entry: InternalStreamEntry): boolean {
    return entry.source === "relay" || !entry.messageAuthor || (this.opts.isOwnMessage?.(entry.messageAuthor) ?? true);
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

    // An interrupted reply stays interrupted: ignore its trailing frames (its bubble lingers, then goes).
    const replyKey = replyTo ?? id;
    const interruptedAt = this.interruptedReplies.get(replyKey);
    if (interruptedAt !== undefined) {
      const finished = Boolean(payload.done || payload.interrupted);
      const restarted = !replyTo && !finished && (seq >= 0 ? seq < interruptedAt : !this.entries.has(id));
      if (!replyTo && finished) this.interruptedReplies.delete(replyKey);
      if (!restarted) return;
      // The same author began another reply that names no message.
      this.interruptedReplies.delete(replyKey);
      this.removeEntry(id, false);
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
          if (existing.room === this.opts.getRoom()) this.feedSpeech(existing);
        }
        this.finalizeEntrySpeech(existing, false);
        this.removeEntry(id, true);
      }
      // A lone finished frame shows nothing: the saved message follows and is spoken from there.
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
      // A reply that went quiet and resumed: its saved message speaks the part not yet heard.
      speech: replyTo && this.recentSpoken.some(record => record.replyTo === replyTo) ? "silent" : "none",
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
      this.feedSpeech(entry);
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
      speech: "none",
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
        if (cur.room === this.opts.getRoom()) this.feedSpeech(cur);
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
      setStatus: status => {
        if (this.disposed || abort.signal.aborted) return;
        const cur = this.entries.get(id);
        if (!cur || cur.status === "interrupted") return;
        cur.status = status;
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
        cur.speech = "silent";
        this.removeEntry(id, true);
      },
    };
  }

  /** Interrupt one stream by ID. Aborts relay requests, stops speech, and emits `agent/interrupt`. */
  interrupt(streamId: string, reason: "user_speech" | "wake" | "user_stop" = "user_stop"): boolean {
    const entry = this.entries.get(streamId);
    if (!entry || entry.status === "interrupted") return false;
    this.markInterrupted(entry, true, reason);
    return true;
  }

  /**
   * The person starts speaking over the assistant, or stops it: interrupt every reply to them that they can see or
   * hear, silence the replies to others, and clear queued speech. Returns how many replies were interrupted.
   */
  interruptAll(reason: "user_speech" | "wake" | "user_stop" = "user_speech"): number {
    this.pendingSpeechQueue.length = 0;
    let count = 0;
    for (const entry of [...this.entries.values()]) {
      if (!this.interruptible(entry)) continue;
      if (!this.isOwn(entry)) {
        // The record keeps the saved message from being read out after all.
        if (entry.speech === "open" || entry.speech === "opening") this.finalizeEntrySpeech(entry, true);
        continue;
      }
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
    this.queueSpeech(reconciled.alreadyHandledForSpeech ? reconciled.unspokenTail : msg.text.trim());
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
        if (finalText.length > entry.text.length) {
          entry.text = finalText;
          entry.speechStream?.update(finalText);
        }
        const record = this.finalizeEntrySpeech(entry, false);
        this.removeEntry(entry.id, true);
        if (record) {
          // This message settles the record; another reply to the same request is spoken on its own.
          this.recentSpoken.splice(this.recentSpoken.indexOf(record), 1);
          return { alreadyHandledForSpeech: true, unspokenTail: "" };
        }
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
    this.recentSpoken.length = 0;
    this.interruptedReplies.clear();
    this.pendingSpeechQueue.length = 0;
  }

  private feedSpeech(entry: InternalStreamEntry): void {
    if (this.disposed || !this.opts.isAutoSpeak()) return;
    if (entry.speechStream) { entry.speechStream.update(entry.text); return; }
    if (entry.speech !== "none") return;
    entry.speech = "opening";
    void (async () => {
      let stream: SpeechOutputStream | null = null;
      try { stream = await this.opts.openSpeechStream(); } catch { /* No voice: the saved message is spoken instead. */ }
      // An interrupted or failed reply changed `speech` meanwhile.
      if (this.disposed || entry.speech !== "opening" || (stream && !this.opts.isAutoSpeak())) {
        stream?.abort();
        entry.speech = "silent";
        return;
      }
      const record = entry.spokenRecord;
      if (!stream) {
        entry.speech = "silent";
        if (!record) return;
        const waiting = this.recentSpoken.indexOf(record);
        if (waiting >= 0) this.recentSpoken.splice(waiting, 1);
        // Its saved message already arrived and was left to this stream.
        else this.queueSpeech(record.rawText);
        return;
      }
      entry.speech = "open";
      if (entry.text.trim()) stream.update(entry.text);
      if (record) stream.end();
      else entry.speechStream = stream;
    })();
  }

  private queueSpeech(text: string): void {
    if (!text || !this.opts.isAutoSpeak()) return;
    this.pendingSpeechQueue.push(text);
    this.pumpSpeechQueue();
  }

  /** Close an entry's speech. Returns the record that keeps its saved message from being spoken again, if any. */
  private finalizeEntrySpeech(entry: InternalStreamEntry, interrupted: boolean): SpokenStreamRecord | null {
    const engaged = entry.speech === "open" || entry.speech === "opening";
    if (interrupted) {
      entry.speechStream?.abort();
      entry.speech = "silent";
    } else {
      entry.speechStream?.end();
    }
    entry.speechStream = null;
    const rawText = entry.text.trim();
    if (!interrupted && !(engaged && rawText)) return null;
    const record: SpokenStreamRecord = { replyTo: entry.replyTo, senderHandle: entry.senderHandle, rawText, interrupted, at: this.now() };
    entry.spokenRecord = record;
    this.recentSpoken.push(record);
    if (this.recentSpoken.length > 24) this.recentSpoken.shift();
    return record;
  }

  private markInterrupted(
    entry: InternalStreamEntry,
    emitRemoteSignal: boolean,
    reason: "user_speech" | "wake" | "user_stop" = "user_stop",
  ): void {
    this.interruptedReplies.set(entry.replyTo ?? entry.id, entry.seq);
    if (this.interruptedReplies.size > 64) {
      const first = this.interruptedReplies.keys().next().value;
      if (first !== undefined) this.interruptedReplies.delete(first);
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
        // A relay's own request ends it, however long its agent thinks; an interrupted bubble has its own timer.
        if (entry.source === "signal" && entry.status !== "interrupted" && entry.updatedAt < cutoff) {
          this.finalizeEntrySpeech(entry, false);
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
