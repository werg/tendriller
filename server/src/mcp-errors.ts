// What an error may tell a connected assistant: the words of one raised on purpose (`knownCode`), and of
// any other, a fault of this service, only the short reference under which its log has it.
import { bytesToHex } from '../../contract/codec.ts';
import { knownCode } from '../../contract/error-codes.ts';
import { HttpError } from './http';

export { knownCode };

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
