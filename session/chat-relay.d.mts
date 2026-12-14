export declare const requestKey: RegExp;
export declare const RELAY_LABELS: Readonly<{ cloud: 'Cloud'; local: 'Local' }>;
export type RelayTarget = keyof typeof RELAY_LABELS;
export declare function directedRequest(text: string): { readonly target: RelayTarget; readonly text: string } | null;
export declare function relayedAnswer(raw: unknown): { readonly answer: string; readonly file?: { readonly name: string; readonly content: string } };
