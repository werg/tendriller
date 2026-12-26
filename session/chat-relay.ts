// An agent a person reaches from a page's browser tab (@cloud: the page's Workers AI; @local: a
// coding agent paired to the tab over loopback, `tendril room-mcp`) answers through that person, who
// posts the answer to the page's conversation as a relay: signed by the person, labeled with the
// agent, never presented as the agent's own signature. These checks are the only data that crosses
// a relay boundary; never interpret returned JSON as commands.

const encoder = new TextEncoder();
const byteLength = (text: string): number => encoder.encode(text).length;
const FILE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}\.[a-zA-Z0-9]{1,10}$/u;

/** A request id: the operation id of the person's signed request message (a v4 UUID). */
export const requestKey = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
export const RELAY_LABELS = Object.freeze({ cloud: 'Cloud', local: 'Local' } as const);
export type RelayTarget = keyof typeof RELAY_LABELS;

export interface DirectedRequest {
  readonly target: RelayTarget;
  readonly text: string;
}

export interface RelayedAnswerFile {
  readonly name: string;
  readonly content: string;
}

export interface RelayedAnswer {
  readonly answer: string;
  readonly file?: RelayedAnswerFile;
}

/**
 * A message that starts with @cloud or @local, and the request it carries (up to 2 KiB); null otherwise.
 */
export function directedRequest(text: string): DirectedRequest | null {
  const match = /^@(cloud|local)(?=$|\s)\s*(.*)$/isu.exec(String(text ?? '').trim());
  if (!match || !match[1]) return null;
  const target = match[1].toLowerCase() as RelayTarget;
  const prompt = (match[2] ?? '').trim();
  if (!prompt || byteLength(prompt) > 2040) throw Error(`Include a request of up to 2 KiB after @${target}.`);
  return { target, text: `@${target} ${prompt}` };
}

/**
 * An agent's answer: up to 1500 bytes of text and at most one text file of up to 10 KiB with a simple name.
 */
export function relayedAnswer(value: unknown): RelayedAnswer {
  const raw = value as { answer?: unknown; file?: { name?: unknown; content?: unknown } | null } | null | undefined;
  if (!raw || typeof raw.answer !== 'string' || !raw.answer.trim() || byteLength(raw.answer) > 1500) {
    throw Error('Expected an answer of up to 1500 bytes.');
  }
  const out: { answer: string; file?: RelayedAnswerFile } = { answer: raw.answer };
  if (raw.file != null) {
    const { name, content } = raw.file;
    if (
      typeof name !== 'string' ||
      !FILE_NAME.test(name) ||
      typeof content !== 'string' ||
      !content ||
      byteLength(content) > 10240 ||
      content.includes('\0')
    ) {
      throw Error('Provide one text file up to 10 KiB with a simple filename.');
    }
    out.file = { name, content };
  }
  return out;
}
