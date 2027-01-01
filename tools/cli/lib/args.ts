// Minimal argument parser. Flags in BOOLEAN never take a value; every other
// `--flag` takes the next argument (or `--flag=value`). `--` ends flag parsing.
// Short flags: -f (file), -h (help).
//
// A switch missing here silently takes the next argument as its value (`--from-dir --message M`
// fails, `--from-dir dir` eats the folder). tools/cli/test/args.test.ts keeps this set in step
// with the help text: every flag written bare in a `[...]` group there, and every flag the CLI reads
// with `Boolean(flags…)`, must be listed; no flag documented with a value may be.

const SWITCHES = [
  "follow", "timings", "tty", "stdin", "json", "pretty", "help", "yes", "headed", "headless", "desktop", "show-url", "events",
  "check-network", "all", "ack-all", "check", "clear", "reassign", "swap", "inherit", "start-over",
  "open", "public", "latest", "pack", "verify", "skip-dry-run", "no-dedup",
  "plan", "force", "keep-local", "no-install", "no-binary", "no-publish", "publish-only", "republish", "no-export", "all-branches", "keep", "dry-run", "std-modules", "eager", "follow-parent", "keep-parent-writers", "announce", "clean",
  "paranoid", "no-paranoid", "browser-first", "bootstrap", "init", "hand-in", "hidden", "restricted", "archived", "apply", "lift",
  // session, hub, tunnel & on-demand daemon
  "on-demand", "no-auto-agent", "passive", "replay-pending", "stay", "leave", "portable", "local", "link-repos", "done", "once", "with-preview", "allow-readers",
  // source & os
  "auto", "allow-rewind", "accept-rules", "from-dir", "allow-unignored", "run-commit-scripts", "snapshot", "no-git", "skip-public-shell", "sandbox", "forward",
  "cargo", "preview", "prune", "no-build", "no-lint", "require-check", "use",
  // shared browser companion (`tendril share`)
  "no-write-approval", "allow-private-net", "readable", "fast",
  // platform verification (`tendril verify`)
  "include-aliases", "require-verified-page",
  // agentic DX (`tendril api|skill|config|qr|os|hub tool|session ask`)
  "quiet", "qr", "invert", "disable", "ansi", "enter", "ctrl-c", "multiple", "with-reducer", "with-actions", "hooks-only", "no-hooks",
] as const;
export const BOOLEAN: Set<string> = new Set(SWITCHES);
/** Flags that may repeat; their values collect into an array (`--param a=1 --param b=2`). */
export const REPEATABLE = new Set(["param"]);

// The flags that take a value: a string (the parser refuses one given without), except the repeatable `param`.
export const VALUES = [
  "account", "access", "ack", "ack-advisory", "actions", "after", "agent", "agent-bio", "agent-handle", "agent-session", "allow-creds", "app", "arg", "artifacts", "as",
  "attach", "audience", "author-time", "badge", "bind", "bio", "body", "branch", "browser", "budget", "by", "caption",
  "category", "cdp", "channel", "channel-log-id", "channel-url", "cli", "close", "cmd", "code", "command", "commit", "compare-build", "context", "credential", "cursor",
  "custody", "cwd", "data", "default", "description", "detail", "dir", "direction", "domain", "durable-interval", "email",
  "error-code", "estimate", "every", "expires", "extends", "file", "finality", "folder", "for", "from", "github",
  "goal", "group", "handle", "harness", "history", "hold", "host", "icon", "id", "idle-grace", "inherit-fields", "input",
  "kind", "kit", "label", "limit", "lines", "machine", "manifest", "max", "max-fact-bytes", "message", "meta",
  "min-age-days", "min-entries", "name", "network", "note", "omit", "operation", "operation-id", "operations", "options", "org", "origin",
  "out", "owner", "owner-grant", "page", "pages", "params", "path", "pattern", "payload", "peers",
  "per-account", "per-key", "per-log", "phase", "pick", "placeholder", "playwright-path", "policies", "port", "preset",
  "profile", "progress", "project", "prompt", "publication", "quiet-zone",
  "ref", "release", "remote", "reply-to", "repo", "repos", "repro", "resolution",
  "role", "room", "rooms", "round", "runs", "say", "scan-interval", "scenario", "scope", "scopes", "search", "server", "service",
  "severity", "since", "since-core", "slug", "sort", "spec", "state", "status", "steps",
  "subdomain", "summary", "table", "tag", "target-date", "template", "text", "theme-color", "tier", "timeout",
  "title", "to", "tool", "topic", "topics", "transport", "type", "ui-branch", "unit", "until", "update", "url", "value",
  "visibility", "wait", "window-ms", "workers", "workspace",
] as const;

export type ValueFlag = typeof VALUES[number];
export type BooleanFlag = typeof SWITCHES[number];
/** What `parseArgs` yields: a switch is a boolean, any other flag its text. */
export type Flags = Partial<Record<BooleanFlag, boolean>> & Partial<Record<ValueFlag, string>> & { param?: string[] };
export interface CommandLine {
  cmd: string | undefined;
  args: string[];
  flags: Flags;
}

const usageError = (message: string): Error & { exit: number } => Object.assign(new Error(message), { exit: 64 });

const SHORT: Record<string, string> = { f: "file", h: "help", p: "pretty", q: "quiet" };

export function parseArgs(argv: string[]): CommandLine {
  const pos: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === undefined) continue;
    if (pos[0] === 'logs' && a === '-f') { flags.follow = true; continue; }
    if (pos[0] === 'exec' && pos.length === 1 && (a === '-it' || a === '-ti' || a === '-i' || a === '-t')) {
      // A TTY already forwards stdin. Accept -i -t and -t -i like -it.
      if (a !== '-i') {
        flags.tty = true;
        delete flags.stdin;
      } else if (!flags.tty) flags.stdin = true;
      continue;
    }
    // Once the program is named its remaining flags belong to the guest.
    if (pos[0] === 'exec' && pos.length === 2) { pos.push(...argv.slice(i)); break; }
    if (a === "--") { pos.push(...argv.slice(i + 1)); break; }
    if (a.startsWith("--") && a.length > 2) {
      let name = a.slice(2);
      let value: string | undefined;
      const eq = name.indexOf("=");
      if (eq >= 0) { value = name.slice(eq + 1); name = name.slice(0, eq); }
      if (BOOLEAN.has(name)) {
        flags[name] = value === undefined ? true : !/^(0|false|no)$/i.test(value);
      } else if (pos[0] === 'skill' && name === 'project') {
        flags[name] = value === undefined ? '.' : value;
      } else if ((pos[0] === 'session' || pos[0] === 'hub') && pos[1] === 'ask' && name === 'input' && value === undefined) {
        flags[name] = 'true';
      } else {
        if (value === undefined) {
          const next = argv[i + 1];
          const nextMissing = next === undefined || next.startsWith("--") || /^-[a-zA-Z]$/.test(next);
          if (pos[0] === 'share' && nextMissing && (name === 'profile' || name === 'cdp')) {
            value = name === 'profile' ? 'own' : 'auto';
          } else {
            if (nextMissing || next === undefined) throw usageError(`--${name} needs a value`);
            value = next;
            i++;
          }
        }
        flags[name] = REPEATABLE.has(name) ? [...((flags[name] as string[] | undefined) ?? []), value] : value;
      }
      continue;
    }
    if (/^-[a-zA-Z]$/.test(a)) {
      const shortKey = a[1];
      const name = shortKey !== undefined ? SHORT[shortKey] : undefined;
      if (!name) throw usageError(`unknown flag ${a}`);
      if (BOOLEAN.has(name)) flags[name] = true;
      else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--") || /^-[a-zA-Z]$/.test(next)) throw usageError(`${a} needs a value`);
        flags[name] = next;
        i++;
      }
      continue;
    }
    pos.push(a);
  }
  return { cmd: pos[0], args: pos.slice(1), flags: flags as Flags };
}

export function intFlag(v: string, name: string, dflt?: number): number;
export function intFlag(v: string | undefined, name: string, dflt: number): number;
export function intFlag(v: string | undefined, name: string, dflt?: undefined): number | undefined;
export function intFlag(v: string | undefined, name: string, dflt?: number): number | undefined {
  if (v === undefined) return dflt;
  const n = Number(v);
  if (String(v).trim() === "" || !Number.isSafeInteger(n)) {
    throw usageError(`--${name} must be a safe integer`);
  }
  return n;
}

/** A time such as `90m`, `8h` or `2d` in milliseconds; null for anything else. */
export function durationMs(value: string): number | null {
  const match = /^(\d{1,4})(m|h|d)$/u.exec(value);
  return match ? Number(match[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as "m" | "h" | "d"] : null;
}
