// Minimal argument parser. Flags in BOOLEAN never take a value; every other
// `--flag` takes the next argument (or `--flag=value`). `--` ends flag parsing.
// Short flags: -f (file), -h (help).
//
// A switch missing here silently takes the next argument as its value (`--from-dir --message M`
// fails, `--from-dir dir` eats the folder). tools/cli/test/args.test.mjs keeps this set in step
// with the help text: every flag written bare in a `[...]` group there, and every flag the CLI reads
// with `Boolean(flags…)`, must be listed; no flag documented with a value may be.

export const BOOLEAN = new Set([
  "follow", "timings", "tty", "stdin", "json", "pretty", "help", "yes", "headed", "headless", "desktop", "show-url", "events",
  "check-network", "all", "ack-all", "check", "clear", "reassign", "swap", "writer", "admin", "inherit", "start-over",
  "open", "public", "latest", "pack", "verify", "skip-dry-run", "wasi", "no-schema", "include-private-programs", "no-dedup",
  "plan", "force", "keep-local", "no-install", "no-binary", "no-publish", "publish-only", "republish", "no-export", "from-host", "all-branches", "keep", "dry-run", "std-modules", "eager", "follow-parent", "keep-parent-writers", "announce", "clean",
  "paranoid", "no-paranoid", "browser-first", "bootstrap", "init", "hidden", "restricted", "archived", "apply", "lift",
  // session, hub, tunnel & on-demand daemon
  "on-demand", "no-auto-agent", "passive", "replay-pending", "portable", "local", "link-repos", "done", "once", "with-preview", "allow-readers",
  // source & os
  "publish-preview", "auto", "move-log", "allow-rewind", "accept-rules", "from-dir", "allow-unignored", "snapshot", "no-git", "skip-public-shell", "sandbox", "forward",
  "cargo", "preview", "prune", "remove", "replace", "install", "no-build", "no-lint", "require-check", "use",
]);
/** Flags that may repeat; their values collect into an array (`--param a=1 --param b=2`). */
export const REPEATABLE = new Set(["param"]);

const SHORT = { f: "file", h: "help", p: "pretty" };

export function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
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
      let value;
      const eq = name.indexOf("=");
      if (eq >= 0) { value = name.slice(eq + 1); name = name.slice(0, eq); }
      if (BOOLEAN.has(name)) {
        flags[name] = value === undefined ? true : !/^(0|false|no)$/i.test(value);
      } else {
        if (value === undefined) {
          if (i + 1 >= argv.length || argv[i + 1].startsWith("--") || /^-[a-zA-Z]$/.test(argv[i + 1])) throw new Error(`--${name} needs a value`);
          value = argv[++i];
        }
        flags[name] = REPEATABLE.has(name) ? [...(flags[name] ?? []), value] : value;
      }
      continue;
    }
    if (/^-[a-zA-Z]$/.test(a)) {
      const name = SHORT[a[1]];
      if (!name) throw new Error(`unknown flag ${a}`);
      if (BOOLEAN.has(name)) flags[name] = true;
      else {
        if (i + 1 >= argv.length || argv[i + 1].startsWith("--") || /^-[a-zA-Z]$/.test(argv[i + 1])) throw new Error(`${a} needs a value`);
        flags[name] = argv[++i];
      }
      continue;
    }
    pos.push(a);
  }
  return { cmd: pos[0], args: pos.slice(1), flags };
}

export function intFlag(v, name, dflt) {
  if (v === undefined) return dflt;
  const n = Number(v);
  if (String(v).trim() === "" || !Number.isSafeInteger(n)) throw Object.assign(new Error(`--${name} must be a safe integer`), { exit: 64 });
  return n;
}
