// Local MCP server for coding agents: JSON-RPC 2.0 over newline-delimited stdin and stdout. Its tools are those of the
// hosted connector, on the same commands (contract/command-line.ts): `read`, `change` and `manage` take a line of shell,
// and `wait_for_messages` waits for the next message. Here the page's own shell runs on this computer, a command for the
// page runs where its log is, with this agent's rights, and any other command is this CLI's own (mcp-program.ts).
import { once } from 'node:events';
import type { Readable } from 'node:stream';
import {
  clampListenSeconds, extractNewFeedMessages, listenLoopInstructions, STDIO_LISTEN_DEFAULT_SECONDS, STDIO_LISTEN_MAX_SECONDS, WAIT_MESSAGES_TOOL,
} from '@tendriller/core/agent-listen';
import { MAX_LINE, runCommandLine, type ShellAsks, type ShellInput, type ShellRun } from '@tendriller/core/command-line';
import { listenOutcome, mcpToolSchema, waitMessagesProperties } from '@tendriller/core/page-mcp';
import { runShellLine } from '@tendriller/core/page-shell';
import { principalIdOf } from '@tendriller/core/principal';
import { namedCommand, type CommandKind } from '@tendriller/core/tendril-commands';
import type { AttachedSession } from './agent.ts';
import { parseJsonObject } from './json.ts';
import { programCommand, PROGRAM_HELP, type Program } from './mcp-program.ts';
import { osTopicOf, runWithNetwork } from './os-network.ts';
import { callOnPage, pageCommandHelp, toolOnPage } from './page-commands.ts';
import { firstFound } from './session.ts';

const PROTOCOL_VERSION = '2025-11-25';
/** How long a line may take. A build is the longest. */
const LINE_TIMEOUT_MS = 300_000;

/** One open page as a call uses it. */
export interface McpPage {
  session: AttachedSession;
  detach(): Promise<unknown>;
}

/** `name` and `arguments` are unread until checked here. */
export interface RpcFrame {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: { name?: unknown; arguments?: unknown; requestId?: unknown };
}

/** The pages the server's tools work on; the caller keeps those it opened. */
export interface McpPages {
  open(ref: string, options?: { signal?: AbortSignal }): Promise<McpPage>;
  /** The one page it serves, for a call that names none (`mcp-stdio --url`). */
  only?: string;
  /** This CLI, for the commands that are not one page's. A server without a workspace has none. */
  program?: Program;
  /** Titles of notices that a new connection is told of. */
  notices?: (options: { signal: AbortSignal }) => Promise<readonly string[]>;
}

const invalid = (message: string) => Object.assign(new Error(message), { code: 'invalid_arguments' });
const plain = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

const PAGE = { type: 'string', minLength: 1, maxLength: 256, description: 'The page: its name in the workspace, its id, a saved context, or the https:// address of a public page. `tendril pages` lists the workspace’s. Not needed for a command that is not about one page.' };
const lineTool = (name: CommandKind, description: string) => mcpToolSchema(name, description, {
  command: { type: 'string', minLength: 1, maxLength: MAX_LINE, description: 'A line of shell, for example `rg -n total /src | head` or `tendril data query items | jq length`.' },
  page: PAGE,
  cwd: { type: 'string', minLength: 1, maxLength: 4096, description: 'The folder to run in: the `cwd` of the last result, to go on there.' },
  stdin: { type: 'string', description: 'Text for the first command to read.' },
}, ['command'], name === 'read');

export const TOOLS = [
  lineTool('read', 'Look at the pages of this workspace with a line of shell. Changes nothing, so it also tries out a command: what the line would write is thrown away. The page’s own shell has its files: /src (source), /mnt (shared drive), /db (data), /www (what is served). `tendril` commands read the rest: pages, queries, SQL, events, chat, history. `tendril help` lists them.'),
  lineTool('change', 'Change a page with a line of shell, and keep what it writes: edit files in /src or /mnt, commit, run a page command, post in its chat, build and publish. `tendril help` lists the commands.'),
  lineTool('manage', 'Run a tendril command that makes or deletes something, or decides who gets in: make, copy or archive a page, let a device in, invite, ban, choose who reads and writes, delete a branch. `tendril help` lists them.'),
  mcpToolSchema(WAIT_MESSAGES_TOOL, `Wait until somebody posts in the page’s chat (${STDIO_LISTEN_DEFAULT_SECONDS} seconds, or up to ${STDIO_LISTEN_MAX_SECONDS}), and get the new messages. Call it after each message you send, and again when it times out, to stay in the conversation.`, {
    page: PAGE,
    ...waitMessagesProperties({ defaultSeconds: STDIO_LISTEN_DEFAULT_SECONDS, maxSeconds: STDIO_LISTEN_MAX_SECONDS }),
    after: { type: 'string', maxLength: 512, description: 'The `after` of an earlier answer, to hear what came since that one.' },
    includeAgentsChannel: { type: 'boolean', description: 'Also hear what the page’s agents write each other.' },
  }, [], true),
];

/** Throws unless the call fits its tool. */
function validateArguments(name: string, args: unknown): asserts args is Record<string, unknown> {
  const spec = TOOLS.find(tool => tool.name === name)?.inputSchema as { properties: Record<string, { type?: string; minLength?: number; maxLength?: number; minimum?: number; maximum?: number }>; required?: readonly string[] } | undefined;
  if (!spec) throw Object.assign(new Error(`There is no tool ${name.slice(0, 64)}. This server has ${TOOLS.map(tool => tool.name).join(', ')}.`), { code: 'unknown_tool' });
  if (!plain(args)) throw invalid('Invalid tool arguments');
  for (const key of spec.required ?? []) if (args[key] === undefined) throw invalid(`${name} needs ${key}`);
  for (const [key, value] of Object.entries(args)) {
    const at = Object.hasOwn(spec.properties, key) ? spec.properties[key]! : null;
    if (at === null) throw invalid(`${name} takes no ${key.slice(0, 64)}`);
    const fits = at.type === 'string' ? typeof value === 'string' && value.length >= (at.minLength ?? 0) && value.length <= (at.maxLength ?? Infinity)
      : at.type === 'integer' ? Number.isSafeInteger(value) && (value as number) >= (at.minimum ?? -Infinity) && (value as number) <= (at.maximum ?? Infinity)
        : typeof value === at.type;
    if (!fits) throw invalid(`${key} must be ${at.type === 'integer' ? `${at.minimum}..${at.maximum}` : `a ${at.type}${at.maxLength ? ` of up to ${at.maxLength} characters` : ''}`}`);
  }
}

/** What an error goes back to, where its message does not say it: the program runs on this computer, and whoever fixes it sees only this. */
function rootCause(error: unknown): string | undefined {
  let at = error;
  for (let depth = 0; at instanceof Error && at.cause instanceof Error && depth < 16; depth++) at = at.cause;
  return at !== error && at instanceof Error && !(error instanceof Error && error.message.includes(at.message)) ? at.message.slice(0, 500) : undefined;
}
function words(error: unknown): string {
  const { code, message, hint, operation } = (error ?? {}) as { code?: unknown; message?: unknown; hint?: unknown; operation?: { operationId?: unknown } }, cause = rootCause(error);
  return `${typeof message === 'string' && message ? message : String(error)}${typeof code === 'string' && code !== message ? ` (${code})` : ''}${cause ? `: ${cause}` : ''}${typeof hint === 'string' ? ` ${hint}` : ''}` +
    (typeof operation?.operationId === 'string' ? ` It may have gone through: tendril data operation ${operation.operationId} says, and the same --operation-id does not run it twice.` : '');
}

/** The newest chat message each page's session has heard: '' where the chat was empty. */
const heard = new WeakMap<AttachedSession, string>();
const feedOf = async (session: AttachedSession): Promise<unknown> => (await callOnPage(session, 'agent_feed', {}, true) as { value?: unknown }).value ?? null;
/** What is in the chat when this server first listens or speaks is not news. */
async function heardUntilNow(session: AttachedSession): Promise<void> {
  if (!heard.has(session)) heard.set(session, extractNewFeedMessages(await feedOf(session), { selfKeys: [], includeAgentsChannel: true }).latestKey ?? '');
}

async function waitForMessages(session: AttachedSession, page: string, args: Record<string, unknown>, signal: AbortSignal) {
  const startedAt = Date.now(), seconds = clampListenSeconds(args.timeoutSeconds, STDIO_LISTEN_DEFAULT_SECONDS, STDIO_LISTEN_MAX_SECONDS);
  if (args.after === undefined) await heardUntilNow(session);
  const after = (args.after as string | undefined) ?? heard.get(session)!;
  const { identity } = session, selfKeys = [identity?.principalId, identity?.id, identity?.publicKey, session.publicKeyHex]
    .flatMap(key => typeof key === 'string' && key ? [key.toLowerCase(), principalIdOf(key) ?? ''] : []).filter(Boolean);
  const look = async () => {
    const { messages, latestKey } = extractNewFeedMessages(await feedOf(session), { afterKey: after, selfKeys, includeAgentsChannel: args.includeAgentsChannel === true });
    return messages.length > 0 ? { messages, latestKey } : null;
  };
  const ended = AbortSignal.any([signal, AbortSignal.timeout(seconds * 1000)]);
  // Reads once subscribed, so what arrives while it reads is found too
  const found = seconds === 0 ? await look() : await firstFound(session, look, ended).catch(error => { if (ended.aborted && !signal.aborted) return null; throw error; });
  signal.throwIfAborted();
  const latest = found?.latestKey ?? after;
  heard.set(session, latest);
  const elapsedSeconds = Math.round((Date.now() - startedAt) / 1000);
  const { listen, listenText } = listenOutcome({
    waited: { pageId: page, ownerWrote: found !== null, after: latest, elapsedSeconds, ...(found ? {} : { timedOut: true }) },
    messages: found?.messages ?? [], pageLabel: `page "${page}"`, targetArg: `page: "${page}"`,
  });
  return { value: listen, text: listenText };
}

/** Run a line on the page's own shell, here on this computer. One that uses the network as the page's OS allows is a job of its own. */
async function runInShell(session: AttachedSession, line: ShellInput, answer: (body: string) => Promise<string>, signal: AbortSignal): Promise<ShellRun | ShellAsks> {
  const topic = await osTopicOf(session);
  if (!topic) throw Object.assign(new Error('This page has no shell. tendril commands work without it, such as tendril source read and tendril source commit.'), { code: 'no_shell' });
  const online = !line.keep || line.answer ? null : await runWithNetwork(session, {
    name: topic.slice(3), cmd: line.cmd, signal, ...(line.cwd === undefined ? {} : { cwd: line.cwd }), ...(line.stdin === undefined ? {} : { stdin: line.stdin }),
    tendril: async ({ body }) => new Response(await answer(new TextDecoder().decode(body ?? new Uint8Array()))),
  });
  if (online) {
    const refused = online.refused.length > 0 ? `Not allowed on this page: ${online.refused.join(', ')}. \`tendril os network\` changes what is.\n` : '';
    return { exitCode: online.exitCode, stdout: online.output, stderr: refused, cwd: line.cwd ?? '/mnt/shared', changes: true, files: [], kept: true };
  }
  const ran = await runShellLine(session, { topic, ...line, signal });
  // The workspace's agent sends what was written; a visitor by address does so itself
  if (!('asks' in ran) && ran.kept && (session as { scopeOperationId?: unknown }).scopeOperationId === undefined) await session.sync();
  return ran;
}

/** Answer one JSON-RPC message; null for a notification. */
export async function handleStdioMcpMessage(pages: McpPages, message: RpcFrame, { signal }: { signal?: AbortSignal } = {}) {
  const id = message?.id ?? null;
  const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result });
  const err = (code: number, text: string) => ({ jsonrpc: '2.0', id, error: { code, message: text } });
  if (!plain(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string' ||
      (message.id !== undefined && message.id !== null && typeof message.id !== 'string' && !(typeof message.id === 'number' && Number.isFinite(message.id)))) {
    return err(-32600, 'Invalid JSON-RPC request');
  }
  if (message.id === undefined) return null;
  const lifetime = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(LINE_TIMEOUT_MS)]);
  if (message.method === 'initialize') {
    const notices = await pages.notices?.({ signal: lifetime }).catch(() => []) ?? [];
    return ok({
      protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: 'tendriller-local-stdio', version: '1.0.0' },
      instructions: [listenLoopInstructions('stdio'), ...(notices.length > 0 ? [`Notices: ${notices.join(', ')}. \`tendril broadcasts\` reads them.`] : [])].join(' '),
    });
  }
  if (message.method === 'ping') return ok({});
  if (message.method === 'tools/list') return ok({ tools: TOOLS });
  if (message.method !== 'tools/call') return err(-32601, `Unknown method: ${message.method}`);

  const params = plain(message.params) ? message.params : {};
  if (typeof params.name !== 'string') return err(-32602, 'Invalid tool call');
  try {
    const args: unknown = params.arguments ?? {};
    validateArguments(params.name, args);
    lifetime.throwIfAborted();
    const page = (args.page as string | undefined) ?? pages.only;
    const open = async (): Promise<AttachedSession> => {
      if (page === undefined) throw Object.assign(new Error('Say which page: `tendril pages` lists them.'), { code: 'page_required' });
      return (await pages.open(page, { signal: lifetime })).session;
    };
    if (params.name === WAIT_MESSAGES_TOOL) {
      const { value, text } = await waitForMessages(await open(), page!, args, lifetime);
      return ok({ structuredContent: value, content: [{ type: 'text', text }] });
    }
    const kind = params.name as CommandKind;
    const ran = await runCommandLine(kind, { line: args.command as string, cwd: args.cwd as string | undefined, stdin: args.stdin as string | undefined }, {
      page: null,
      schemaOf: toolOnPage,
      program: async (given, stdin, spelled) => {
        // What the page's own table has a command or help for is answered from it
        const asks = given.filter(word => word !== 'help' && word !== '--help' && word !== '-h'), command = namedCommand(asks)?.command;
        if (command ? toolOnPage(command.tool) !== null : !pages.program && given.length !== asks.length) return null;
        if (asks.length === 0) return { code: 0, out: `${pageCommandHelp([])}\n${pages.program ? PROGRAM_HELP : ''}`, err: '' };
        const found = programCommand(given, kind, page, spelled);
        if ('refused' in found) return { code: 2, out: '', err: `${found.refused}\n` };
        if (!pages.program) return { code: 2, out: '', err: `tendril: ${given.slice(0, 2).join(' ')} needs a workspace, and this server has only the page.\n` };
        return pages.program(found.argv, { stdin, signal: lifetime });
      },
      call: async (tool, given, does) => {
        const session = await open();
        // The wait that follows hears what comes from here on
        if (tool === 'agent_message') await heardUntilNow(session).catch(() => {});
        return { value: await callOnPage(session, tool, given, does === 'read'), text: null };
      },
      shell: async (line, answer) => runInShell(await open(), line, answer, lifetime),
      refusal: error => lifetime.aborted ? null : words(error),
      fault: words,
    });
    return ok({
      structuredContent: ran, isError: ran.exitCode !== 0 && ran.stdout === '' && ran.stderr !== '',
      content: [{ type: 'text', text: [ran.stdout, ran.stderr, ran.exitCode === 0 ? '' : `exit ${ran.exitCode}\n`].filter(Boolean).join('') || '(no output)\n' }],
    });
  } catch (error) {
    const { code } = (error ?? {}) as { code?: unknown };
    return ok({ isError: true, structuredContent: { code: typeof code === 'string' ? code : 'tool_failed', message: words(error) }, content: [{ type: 'text', text: words(error) }] });
  }
}

export interface ServeStdioMcpOptions {
  input?: Readable;
  output?: NodeJS.WritableStream;
  signal?: AbortSignal;
  handle?: typeof handleStdioMcpMessage;
}

/** The longest unfinished line the server keeps. */
const MAX_FRAME = 1024 * 1024;

// Read bounded frames rather than letting readline retain an unbounded line.
export async function serveStdioMcp(
  pages: McpPages,
  { input = process.stdin, output = process.stdout, signal, handle = handleStdioMcpMessage }: ServeStdioMcpOptions = {},
): Promise<void> {
  const active = new Map<string, AbortController>(), pending = new Set<Promise<void>>();
  const disconnected = new AbortController();
  const lifetime = AbortSignal.any([disconnected.signal, ...(signal ? [signal] : [])]);
  let frame = Buffer.alloc(0), skipping = false;
  const write = async (response: unknown) => {
    if (response !== null && !output.write(JSON.stringify(response) + '\n'))
      await once(output, 'drain', { signal: lifetime });
  };
  const reply = async (line: string) => {
    let message: RpcFrame;
    try { message = parseJsonObject(line) as RpcFrame; }
    catch { return write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
    if (message?.method === 'notifications/cancelled' && message.id === undefined) {
      active.get(JSON.stringify(message.params?.requestId))?.abort(new Error('MCP caller cancelled the request'));
      return;
    }
    const key = JSON.stringify(message?.id), cancellation = new AbortController();
    if (message?.id !== undefined && (active.has(key) || active.size >= 16)) {
      return write({ jsonrpc: '2.0', id: message.id, error: { code: -32600, message: 'Duplicate or excessive outstanding request' } });
    }
    if (message?.id !== undefined) active.set(key, cancellation);
    try { await write(await handle(pages, message,
      { signal: AbortSignal.any([lifetime, cancellation.signal]) })); }
    finally { if (active.get(key) === cancellation) active.delete(key); }
  };
  const abort = () => input.destroy?.();
  signal?.addEventListener('abort', abort, { once: true });
  const tooLong = () => write({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'MCP input frame exceeds 1 MiB' } });
  try {
    signal?.throwIfAborted();
    for await (const chunk of input) {
      if (lifetime.aborted) break;
      let bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (skipping) {
        const end = bytes.indexOf(10);
        if (end === -1) continue;
        skipping = false;
        bytes = bytes.subarray(end + 1);
      }
      frame = Buffer.concat([frame, bytes]);
      let newline: number;
      while ((newline = frame.indexOf(10)) !== -1) {
        const line = frame.subarray(0, newline).toString('utf8').trim();
        frame = frame.subarray(newline + 1);
        if (newline > MAX_FRAME) { await tooLong(); continue; }
        if (!line) continue;
        const task = reply(line);
        pending.add(task);
        void task.then(() => pending.delete(task), () => pending.delete(task));
      }
      // A line with no end in sight is refused and skipped to its newline; the server goes on
      if (frame.length > MAX_FRAME) {
        frame = Buffer.alloc(0);
        skipping = true;
        await tooLong();
      }
    }
  } finally {
    disconnected.abort(new Error('MCP input closed'));
    signal?.removeEventListener('abort', abort);
    await Promise.allSettled(pending);
  }
}
