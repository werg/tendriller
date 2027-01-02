// Whether an error was raised on purpose. One that was carries a code (Tendriller's and Chronolog's)
// and words meant to be read; any other is a fault, whose own words are for a log and not for whoever
// asked. `AUTHORITY_ASK:<word>@<place>` is Chronolog's, for a right somebody lacks.
const CODE = /^(?:[A-Za-z][A-Za-z0-9_:.-]{0,63}|AUTHORITY_ASK:[a-z][a-z0-9_.-]{0,63}@\S{1,256})$/u;
/** A message that is its code: `UNKNOWN_TOPIC:notes`, or a program's `reducer:crash: …`. */
const CODED_MESSAGE = /^(?:[A-Z][A-Z0-9_]{3,63}(?=$|:\S*$)|(?:vm|wasm|reducer|os|proc|wasi|sql|output):[a-z0-9_]+(?=$|:))/u;
/** Codes whose words come from whatever failed underneath. */
const HIDDEN = new Set(['HOST_FAULT', 'CONTENT_BROKEN']);

/** The code `error` was raised with, or null when nothing meant anybody to read it. */
export function knownCode(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  const own = (error as { code?: unknown }).code;
  if (typeof own !== 'string') return CODED_MESSAGE.exec(error.message)?.[0] ?? null;
  return CODE.test(own) && !own.startsWith('ERR_') && !HIDDEN.has(own) ? own : null;
}

/** A refusal in words, with the HTTP status that a server answers it with. */
export class Refusal extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string = code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
