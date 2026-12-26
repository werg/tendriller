// Finality-wait guard: apps never wait for finality. Finality is an opt-in hook for the few
// transactions that need it (docs/design/PEER_TO_PEER.md), so every `.finalized(`, `.whenFinal(` and
// `.queryFinal(` call in shipped code is listed in budgets.json `finalityWaits`, each with its kind:
//   opt-in  the flow asked for finality on purpose (e.g. an explicit settle option), with the reason;
//   debt    a normal flow that still waits for finality and should not (a performance finding: the
//           user waits for the notary's watermark). The list may only shrink.
// A call site that is not listed fails `bench:gate`; a listed one that is gone is reported so the
// list stays exact. Sites are keyed by file and call (`op.finalized`), so editing the line changes nothing.
//
//   node scripts/bench/finality-guard.ts [--root DIR] [--budgets FILE] [--json]
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

/** Shipped sources: the session SDK, runtime, contract helpers, CLI and the templates/helpers pages build from. */
export const FINALITY_SCAN_DIRS: string[] = [
  'session', 'runtime/src', 'contract', 'tools/cli/lib', 'collaboration', 'docs/tutorial/templates', 'docs/tutorial/shared',
];
const SOURCE = /\.(mjs|js|ts|mts)$/;
const SKIP = /(^|\/)(test|tests|node_modules|dist|vendor)(\/|$)|\.test\.|\.spec\.|\.d\.m?ts$/;
const CALL = /([\w$]+(?:\([^()]*\))?(?:\??\.[\w$]+)*)?\??\.(finalized|whenFinal|queryFinal)\s*\(/;

export interface FinalityCallSite {
  key: string;
  file: string;
  line: number;
  text: string;
}

export interface FinalityBudgets {
  finalityWaits?: {
    maxDebt?: number;
    sites?: Record<string, { kind: string; why?: string }>;
  };
}

export interface FinalityGuardRow {
  scenario: string;
  kind: string;
  metric: string;
  value: string | number;
  budget: string | number;
  ok: boolean;
  enforced: boolean;
}

function* files(root: string, directory: string): Generator<string> {
  let entries: string[];
  try {
    entries = readdirSync(join(root, directory));
  } catch {
    return;
  }
  for (const name of entries) {
    const path = join(directory, name);
    if (SKIP.test(path)) continue;
    const stats = statSync(join(root, path));
    if (stats.isDirectory()) yield* files(root, path);
    else if (SOURCE.test(name)) yield path;
  }
}

/** Every call that reads or waits for finality (`.finalized(`, `.whenFinal(`, `.queryFinal(`) outside comments: { key, file, line, text }. */
export function finalityCallSites(root: string, dirs: string[] = FINALITY_SCAN_DIRS): FinalityCallSite[] {
  const sites: FinalityCallSite[] = [];
  for (const directory of dirs) {
    for (const file of files(root, directory)) {
      const lines = readFileSync(join(root, file), 'utf8').split('\n');
      const repeats = new Map<string, number>();
      lines.forEach((source, index) => {
        const trimmed = source.trim();
        if (!CALL.test(trimmed) || /^(\/\/|\*|\/\*)/.test(trimmed)) return;
        const text = trimmed.replace(/\s+/g, ' ').slice(0, 160);
        const [, on = '', wait] = CALL.exec(trimmed)!;
        const call = `${on}.${wait}`;
        // The same call twice in one file: the second is `#2`, and so on.
        const nth = (repeats.get(call) ?? 0) + 1;
        repeats.set(call, nth);
        sites.push({ key: `${relative(root, join(root, file))}: ${call}${nth > 1 ? ` #${nth}` : ''}`, file, line: index + 1, text });
      });
    }
  }
  return sites;
}

/** Rows like gate.ts check(): unlisted sites fail; debt is reported (and budgeted as a count). */
export function checkFinality(root: string, budgets: FinalityBudgets | null | undefined): FinalityGuardRow[] {
  const listed = budgets?.finalityWaits?.sites ?? {};
  const sites = finalityCallSites(root);
  const rows: FinalityGuardRow[] = [];
  const seen = new Set<string>();
  for (const site of sites) {
    seen.add(site.key);
    const entry = listed[site.key];
    rows.push({
      scenario: 'finality',
      kind: entry ? entry.kind : 'unlisted',
      metric: `${site.file}:${site.line}`,
      value: site.text,
      budget: entry?.why ?? 'list it in budgets.json finalityWaits (opt-in with a reason) or stop waiting',
      ok: Boolean(entry),
      enforced: true,
    });
  }
  for (const key of Object.keys(listed)) {
    if (!seen.has(key)) {
      rows.push({
        scenario: 'finality',
        kind: 'gone',
        metric: key.split(':')[0],
        value: key,
        budget: 'remove from budgets.json finalityWaits',
        ok: true,
        enforced: false,
      });
    }
  }
  const debt = sites.filter((site) => listed[site.key]?.kind === 'debt').length;
  const maxDebt = budgets?.finalityWaits?.maxDebt;
  if (Number.isInteger(maxDebt)) {
    rows.push({
      scenario: 'finality',
      kind: 'count',
      metric: 'debt call sites (normal flows waiting for finality)',
      value: debt,
      budget: maxDebt!,
      ok: debt <= maxDebt!,
      enforced: true,
    });
  }
  return rows;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: {
      root: { type: 'string', default: resolve(import.meta.dirname, '../..') },
      budgets: { type: 'string', default: new URL('./budgets.json', import.meta.url).pathname },
      json: { type: 'boolean' },
    },
  });
  const rows = checkFinality(resolve(values.root), JSON.parse(readFileSync(values.budgets, 'utf8')) as FinalityBudgets);
  if (values.json) console.log(JSON.stringify(rows, null, 2));
  else {
    for (const row of rows) {
      console.log(`${row.ok ? 'ok  ' : 'FAIL'} ${row.kind.padEnd(8)} ${row.metric.padEnd(52)} ${String(row.value).slice(0, 110)}`);
    }
  }
  const failed = rows.filter((row) => !row.ok && row.enforced).length;
  if (!values.json) console.log(`finality guard: ${rows.length} rows, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}
