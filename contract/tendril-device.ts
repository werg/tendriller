// `tendril` in a terminal of the page, answered by a device that is on it: the request of the program in the page's
// shell (contract/os-tendril.ts) goes to the device of the person who typed the line, and runs there with what that
// device may do (session/log-tendril.ts). A script can say it too, which may be somebody else's: what gives visitors
// other code, lets people in or cannot be undone is asked first, of the person themselves.
import { readAsk, TENDRIL_ORIGIN, tendrilAnswer } from './os-tendril.ts';
import { pageTool } from './page-tools.ts';
import { spells } from './shell-words.ts';
import { CommandError, namedCommand, runTendril, type CommandCall } from './tendril-commands.ts';

export interface TendrilDevice {
  /** `tendril.read` or `tendril.write` of whoever holds the page's log for this device. */
  call(method: 'tendril.read' | 'tendril.write', args: [operation: string, args: Record<string, unknown>]): Promise<unknown>;
  /** Whether the person says yes to the command that `words` are; `program` asks for it, in plain words. */
  ask(asked: { readonly words: readonly string[]; readonly line: string; readonly about: string; readonly program: string; readonly signal: AbortSignal | null }): boolean | Promise<boolean>;
}

/** A line as it could be typed: words with anything else than plain letters in quotes. */
const lineOf = (words: readonly string[]): string => ['tendril', ...words].map(word => /^[\w@%+=:,./-]+$/u.test(word) ? word : `'${word.replaceAll('\'', '\'\\\'\'')}'`).join(' ');

/** What `tendril` asks in a terminal, answered in the two ways a program there runs. */
export function tendrilOnDevice({ call, ask }: TendrilDevice) {
  const answer = async (body: Uint8Array | null, program: string, signal: AbortSignal | null, typed = ''): Promise<string> => {
    const { words, stdin } = readAsk(new TextDecoder().decode(body ?? new Uint8Array())), known = namedCommand(words)?.command;
    // What needs an account, or the server that keeps the page's address
    if (known && pageTool(known.tool) === null) {
      return tendrilAnswer({ code: 2, out: '', err: `tendril: tendril ${known.name} does not run in a terminal of a page. The connector has it, and the tendril program on your computer.\n` });
    }
    return tendrilAnswer(await runTendril(words, stdin, {
      pageId: null, applicationId: null, runs: ['read', 'change', 'manage'], schemaOf: pageTool, newId: () => `terminal.${crypto.randomUUID()}`,
      allow: async ({ command, does }: CommandCall) => {
        if ((does === 'manage' || command.publishes) && !spells(typed, words) && !await ask({ words, line: lineOf(words), about: command.about, program, signal })) throw new CommandError(`tendril ${command.name} was not allowed.`, 'not_allowed');
      },
      run: async ({ tool, args, does }: CommandCall) => ({ value: await call(does === 'read' ? 'tendril.read' : 'tendril.write', [tool, args]) }),
      refusal: error => {
        const { message = String(error), code } = error as { message?: string; code?: unknown };
        return typeof code === 'string' && code !== message ? `${message} (${code})` : message;
      },
    }));
  };
  return {
    /** For a program that runs on in a terminal: a service of `createOutside` at `TENDRIL_ORIGIN`. */
    service: async ({ body, program, signal }: { readonly body: Uint8Array | null; readonly program: string; readonly signal: AbortSignal }, line = ''): Promise<Response> =>
      new Response(await answer(body, program, signal, line)),
    /** For a line that runs at once: `outside` of such a run. What the person typed out themselves needs no question. */
    outside: async ({ url, body }: { readonly url: string; readonly body: Uint8Array | null }, line = ''): Promise<{ status: number; body: Uint8Array } | { error: 'offline' }> =>
      new URL(url).origin === TENDRIL_ORIGIN ? { status: 200, body: new TextEncoder().encode(await answer(body, 'A script in the line you typed', null, line)) } : { error: 'offline' },
  };
}
