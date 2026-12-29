// What an error may tell a connected assistant. An error somebody raised on purpose carries a code
// (Tendriller's and Chronolog's) and words meant to be read; any other is a fault of this service,
// whose own words stay in its log under a short reference.
import { bytesToHex } from '../../contract/codec.ts';
import { ContractError } from '../../contract/index.ts';
import { HttpError } from './http';

const CODE = /^[A-Za-z][A-Za-z0-9_:.-]{0,63}$/u;
/** A message that is its code: `UNKNOWN_TOPIC:notes`, or a program's `reducer:crash: …`. */
const CODED_MESSAGE = /^(?:[A-Z][A-Z0-9_]{3,63}(?=$|:\S*$)|(?:vm|wasm|reducer|os|proc|wasi|sql|output):[a-z0-9_]+(?=$|:))/u;
/** Codes whose words come from whatever failed underneath. */
const HIDDEN = new Set(['HOST_FAULT', 'CONTENT_BROKEN']);

/** The code `error` was raised with, or null when nothing meant an assistant to read it. */
export function knownCode(error: unknown): string | null {
  if (error instanceof HttpError || error instanceof ContractError) return error.code;
  if (!(error instanceof Error)) return null;
  const own = (error as { code?: unknown }).code;
  if (typeof own !== 'string') return CODED_MESSAGE.exec(error.message)?.[0] ?? null;
  return CODE.test(own) && !own.startsWith('ERR_') && !HIDDEN.has(own) ? own : null;
}

/** Log `error` and answer the reference that finds it there. */
export function logFault(error: unknown): string {
  const reference = bytesToHex(crypto.getRandomValues(new Uint8Array(4)));
  console.error(`MCP fault ${reference}`, error);
  return reference;
}

/** What an assistant is told of a fault of this service. */
export const fault = (error: unknown): HttpError =>
  new HttpError(500, 'internal', `Tendriller failed while doing that (reference ${logFault(error)}).`);

/** The code and words a tool result carries for `error`, where the endpoint answers it as one. */
export function toldOf(error: unknown): { code: string; message: string } {
  const code = knownCode(error);
  return code === null ? { code: 'internal', message: fault(error).message } : { code, message: (error as Error).message };
}
