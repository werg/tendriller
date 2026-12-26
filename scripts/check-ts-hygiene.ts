#!/usr/bin/env node
// Fast (< 0.2s) TypeScript hygiene guardrail run by `npm run typecheck`:
// forbids `@ts-ignore`, `@ts-nocheck`, and new explicit `any` types (`: any`, `as any`, `<any>`,
// `Array<any>`, `Record<..., any>`, `any[]`) in production code (with a tiny explicit allowlist
// that may only shrink). Test files (`test/`, `*.test.ts`, `*.spec.ts`) are held to zero
// `@ts-ignore` / `@ts-nocheck`, while production code is held to zero new `any`.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** Strip strings and comments while preserving line count so regex scans only touch real code. */
function stripCommentsAndStrings(src: string): string {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (c === undefined) break;
    const next = src[i + 1];
    if (c === '/' && next === '/') {
      while (i < n && src[i] !== '\n') i++;
    } else if (c === '/' && next === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
    } else if (c === "'" || c === '"' || c === '`') {
      const q = c;
      out += ' ';
      i++;
      while (i < n && src[i] !== q) {
        if (src[i] === '\\') {
          if (src[i + 1] === '\n') out += '\n';
          i += 2;
          continue;
        }
        if (src[i] === '\n') out += '\n';
        i++;
      }
      i++;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

const ANY_RE = new RegExp(`(?::\\s*a` + `ny\\b|\\bas\\s+a` + `ny\\b|<a` + `ny>|Array<\\s*a` + `ny\\s*>|Record<[^,>\\n]+,\\s*a` + `ny\\s*>|\\ba` + `ny\\s*\\[\\])`, 'g');
const SUPPRESS_RE = /^\s*\/\/\s*(@ts-ignore|@ts-nocheck)\b/gm;
const IS_TEST_RE = /(?:^|\/)test\/|\.(?:test|spec)\.ts$/u;

/** Intentional production `any` ceilings (may only shrink). */
export const ALLOWED_PROD_ANY: ReadonlyMap<string, number> = new Map([
  ['docs/tutorial/shared/helpers/namlu-types.d.mts', 3], // generic query defaults = any
  ['scripts/types/test.d.ts', 5], // test-only ambient globals
  ['server/src/http.ts', 1], // isPlainObject legacy guard
]);

/** Cleaned test suites held to zero explicit `any` (ceiling = 0). */
const TEST_ANY_CEILING: ReadonlyMap<string, number> = new Map([
  ['contract/test/', 0],
  ['runtime/test/', 0],
  ['test/e2e/', 0],
  ['scripts/test/browser/', 0],
]);

/** Intentional `@ts-nocheck` allowlist (generated / foreign-target files only). */
const ALLOWED_SUPPRESSIONS: ReadonlySet<string> = new Set([]);

export function findTsHygieneViolations(root: string): string[] {
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--', '*.ts', '*.tsx', '*.mts', '*.cts', '*.d.ts', '*.d.mts'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 << 20,
  })
    .split('\n')
    .filter(Boolean)
    .filter(f => existsSync(join(root, f)) && !f.startsWith('dist/') && !f.includes('node_modules/'));

  const violations: string[] = [];
  for (const file of files) {
    const raw = readFileSync(join(root, file), 'utf8');
    if (!ALLOWED_SUPPRESSIONS.has(file)) {
      for (const match of raw.matchAll(SUPPRESS_RE)) {
        violations.push(`${file}: forbidden ${match[1] ?? '@ts-ignore'}`);
      }
    }
    if (!IS_TEST_RE.test(file)) {
      const code = stripCommentsAndStrings(raw);
      const count = code.match(ANY_RE)?.length ?? 0;
      const limit = ALLOWED_PROD_ANY.get(file) ?? 0;
      if (count > limit) {
        violations.push(`${file}: found ${count} explicit \`any\` usage(s) (allowed: ${limit}); use concrete types or \`unknown\``);
      }
    } else {
      for (const [prefix, limit] of TEST_ANY_CEILING) {
        if (file.startsWith(prefix)) {
          const code = stripCommentsAndStrings(raw);
          const count = code.match(ANY_RE)?.length ?? 0;
          if (count > limit) {
            violations.push(`${file}: found ${count} explicit \`any\` usage(s) in cleaned test suite (allowed: ${limit}); use concrete types or \`unknown\``);
          }
          break;
        }
      }
    }
  }
  return violations;
}

if (process.argv[1] && import.meta.url === new URL(`file://${resolve(process.argv[1])}`).href) {
  const root = resolve(import.meta.dirname, '..');
  const violations = findTsHygieneViolations(root);
  if (violations.length > 0) {
    console.error(`TypeScript hygiene guardrail failed (${violations.length}):\n` + violations.map(v => `  - ${v}`).join('\n'));
    process.exit(1);
  }
  console.log('TypeScript hygiene guardrail passed.');
}
