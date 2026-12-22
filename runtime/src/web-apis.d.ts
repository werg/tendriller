// The few members of browser APIs that TypeScript's DOM library lacks, as the runtime reads them.
export {};

declare global {
  interface PageSpeechRecognition extends EventTarget {
    lang: string;
    continuous: boolean;
    interimResults: boolean;
    processLocally?: boolean;
    onresult: ((event: { results?: ArrayLike<ArrayLike<{ transcript?: string }> & { isFinal?: boolean }> }) => void) | null;
    onerror: ((event: { error?: string }) => void) | null;
    onend: (() => void) | null;
    start(...args: unknown[]): void;
    stop(): void;
    abort(): void;
  }
  interface PageSpeechRecognitionConstructor {
    new (): PageSpeechRecognition;
    prototype: PageSpeechRecognition;
    available?(options: { langs: string[]; processLocally: boolean }): Promise<string>;
  }
  interface Window {
    SpeechRecognition?: PageSpeechRecognitionConstructor;
    webkitSpeechRecognition?: PageSpeechRecognitionConstructor;
    webkitOfflineAudioContext?: typeof OfflineAudioContext;
    /** Set by a host that wants the page to run without its service worker. */
    __TENDRIL_NO_SW__?: boolean;
  }
  // Only asked whether they are there.
  interface Navigator {
    readonly bluetooth?: unknown;
    readonly usb?: unknown;
    readonly serial?: unknown;
    readonly hid?: unknown;
    readonly xr?: unknown;
    readonly contacts?: { select?: unknown };
    readonly keyboard?: { lock?: unknown };
    readonly getBattery?: unknown;
  }
}
