// What an agent connected through a Tendriller server cannot do, said where it finds out. A page's
// programs (its shell, Python, a build) run on the device that asks for them, and a Worker may not
// compile Wasm: `tendril mcp-stdio --url <page>` is such a device. The server reads what others ran
// from the results they signed. A command that landed after one its author had not seen yet has no
// signed result for the state it met, so there the server's copy of the page ends.
import type { LogApplicationSession } from '@chronolog/peer-session/log-service';
import { Refusal } from '../../contract/error-codes.ts';
import { ContractError } from '../../contract/index.ts';
import { isStopError, type StoppedCommand } from '../../contract/page-stops.ts';
import { fault, knownCode } from './mcp-errors';
import { HttpError } from './http';

/** What V8 says in a Worker about any program a page brings. */
const NO_PROGRAMS = /code generation disallowed/iu;
const DEVICE = 'connect with the tendril CLI instead (`tendril mcp-stdio --url <page address>`, or `tendril join <page address>`), which runs programs on your own machine';

export const programToolError = (name: string): HttpError =>
  new HttpError(409, 'needs_own_device', `${name} runs a program of the page, and this address runs none: ${DEVICE}.`);

/** A stop only this server has: every device of the page goes on past it, so nobody should take the command back. */
export const onlyHere = (stop: Pick<StoppedCommand, 'details'>): boolean => NO_PROGRAMS.test(stop.details ?? '');

/** Says that this server's copy of the page ends before its newest changes, or null when it has them all. */
export function readsBehind(app: LogApplicationSession): string | null {
  for (const stop of app.session.interruptedFolds.values()) {
    if (NO_PROGRAMS.test(stop.message ?? '')) return `This address does not show the newest changes of the page: they follow a command it cannot run. To see them, ${DEVICE}.`;
  }
  return null;
}

/**
 * `error` with its own code and words: the caller acts for a member of the page, and "Internal server
 * error" would leave them nothing to act on. A fault of this service is told only by its reference.
 */
export function namedError(error: unknown): unknown {
  if (!(error instanceof Error) || error instanceof HttpError || error instanceof ContractError) return error;
  if (error instanceof Refusal) return new HttpError(error.status, error.code, error.message);
  const code = knownCode(error);
  if (code === null) return fault(error);
  return new HttpError(code.endsWith('not_found') ? 404 : 409, code, error.message || code);
}

/** `error` of a call on `app`, in words that hold for an agent connected here. */
export function hostedCallError(app: LogApplicationSession, error: unknown): unknown {
  const behind = readsBehind(app);
  if (isStopError(error)) {
    // The write is on the page's log and only the wait for its result ended here (`stopIn`, Chronolog OS)
    if (behind !== null && (error as { sent?: unknown }).sent === true) {
      return new HttpError(409, 'needs_own_device',
        `This change is saved, so do not send it again. This address cannot show its result: the page's programs run on other devices. To see it, ${DEVICE}.`);
    }
    const causes: string[] = [];
    for (let at: unknown = error; at instanceof Error && causes.length < 8; at = at.cause) causes.push(at.message);
    if (behind !== null || NO_PROGRAMS.test(causes.join('\n'))) {
      return new HttpError(409, 'needs_own_device', error.code === 'FOLD_STOPPED' && behind !== null
        ? `Nothing was changed. ${behind}` : `Nothing was changed: this runs a program of the page, and this address runs none. To run it, ${DEVICE}.`);
    }
    return new HttpError(409, error.code, error.message);
  }
  const named = namedError(error);
  return behind !== null && named instanceof HttpError ? new HttpError(named.status, named.code, `${named.message} ${behind}`, named.extra, named.headers) : named;
}
