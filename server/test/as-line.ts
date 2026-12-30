// An operation of the connector as an assistant asks for it: a tool of that name, or else the command of `tendril` that
// stands for it, on the page whose application the arguments name. What the command prints is read back.
import { env } from 'cloudflare:test';
import { commandLineFor } from '../../contract/tendril-commands.ts';
import { toolListed } from '../src/mcp-tool-list';

export interface Asked { readonly name: string; readonly arguments: Record<string, unknown> }
/** Those that `asLine` made, whose answers `readBack` reads. */
const made = new WeakSet<Asked>();

export async function asLine(name: string, given: Record<string, unknown> = {}): Promise<Asked> {
  const { applicationId, ...args } = given;
  const page = applicationId === undefined ? {} : { page: (await env.ACCOUNTS.prepare(`SELECT id FROM tendrils WHERE application_id=?1
    OR json_extract(summary_json,'$.application.id')=?1 OR id IN (SELECT page_id FROM mcp_connections WHERE application_id=?1)`).bind(applicationId).first<string>('id')) ?? 'aaaaaaaaaaaa' };
  if (toolListed(name, null)) return { name, arguments: { ...args, ...page } };
  const command = commandLineFor(name, args);
  if (!command) return { name, arguments: given };
  const asked = { name: command.does, arguments: { command: command.line, ...page } };
  made.add(asked);
  return asked;
}

/** The answer in the shape that a tool of its own would give: a refusal's code is what its words end with. */
export function readBack<T extends { isError?: boolean; structuredContent?: any }>(asked: Asked, result: T): T {
  const ran = result?.structuredContent;
  if (!made.has(asked) || typeof ran?.exitCode !== 'number') return result;
  if (ran.exitCode !== 0 && ran.stdout === '') {
    const said = String(ran.stderr).replace(/^tendril: /u, '').trim(), code = /(?:^|\()([a-z][a-z0-9_]*)\)?$/u.exec(said)?.[1];
    return { ...result, isError: true, structuredContent: { code, message: said.replace(/ \([a-z0-9_]+\)$/u, '') } };
  }
  let value: unknown = ran.stdout;
  try { value = JSON.parse(ran.stdout); } catch { /* A file, or a text of its own */ }
  return { ...result, isError: false, structuredContent: value, content: [{ type: 'text', text: ran.stdout }] };
}
