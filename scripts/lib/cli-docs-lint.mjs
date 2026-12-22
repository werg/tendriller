// The CLI is the standalone `tendril` binary. Documentation and onboarding tell people to run `tendril …`; running the CLI
// through npm or Node is the npm kit's route, for developers on Node 24+, and is written only inside a Markdown section
// marked `<!-- npm-route -->` … `<!-- /npm-route -->` that names Node 24. Nothing claims Node 22 support.
import { existsSync, globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** What a reader would run to get or run the CLI through npm or Node. */
export const NPM_CLI_PATTERNS = Object.freeze([
  { name: 'npx tendril', pattern: /\bnpx\s+(?:--\S+\s+)*tendril\b/u },
  { name: 'node …/tendril.mjs', pattern: /\bnode\s+(?:--\S+\s+)*\S*tendril\.mjs\b/u },
  { name: 'node_modules/.bin/tendril', pattern: /node_modules\/\.bin\/tendril\b/u },
  // An npm copy at the front of PATH runs on whichever Node the shell has, and hides the standalone binary.
  { name: 'node_modules/.bin on PATH', pattern: /\bPATH\b[^\n]*node_modules[^\n]{0,8}\.bin\b|node_modules\/\.bin\b[^\n]*\bPATH\b/u },
  { name: 'workspace npm script', pattern: /\bnpm\s+run\s+(?:page:new|init|deploy|agent|status|logs)\b/u },
  { name: 'npm install of the tools package', pattern: /\bnpm\s+(?:install|i|ci|add)\b[^\n]*(?:tendriller-tools|@tendriller\/tools)/u },
  { name: 'node tendriller-bootstrap', pattern: /\bnode\s+\S*tendriller-bootstrap\.mjs\b/u },
]);
/** A claim that Node 22 is supported. */
export const NODE_22_CLAIMS = Object.freeze([
  /\bNode(?:\.js)?\s*(?:v)?22(?:\.\d+)*\s*(?:\+|or\s+(?:newer|later|above)|and\s+(?:newer|later|above))/iu,
  /\bNode(?:\.js)?\s*>=\s*22\b/iu,
  /"node"\s*:\s*">=\s*22/u,
  /\bnode22\b/u,
]);
const OPEN = '<!-- npm-route -->', CLOSE = '<!-- /npm-route -->';

/** User-facing documentation and onboarding: every Markdown guide, README and skill, and the host's served copy. */
export function cliDocumentFiles(root) {
  const markdown = globSync(['*.md', 'docs/**/*.md', '.tendriller/templates/**/*.md', 'plugin/**/*.md', 'tools/**/*.md', 'scripts/bootstrap/*.md'], { cwd: root })
    .filter(file => !file.includes('node_modules/'))
    // The changelogs record what earlier releases said.
    .filter(file => !['CHANGELOG.md', 'docs/CHANGELOG.md'].includes(file));
  const served = ['server/src/landing.ts', 'server/src/site-copy.json', 'server/src/agent-platforms.ts', 'server/src/capability-catalog.ts',
    'server/src/mcp-guide.ts', 'contract/onboarding.mjs', 'contract/cli-install.mjs', 'plugin/antigravity/hooks/session-start.mjs',
    // What the CLI itself tells people to do
    'tools/cli/lib/cli.mjs', 'tools/cli/lib/companion.mjs'];
  return [...markdown, ...served.filter(file => existsSync(join(root, file)))].sort();
}

/** Every violation in one document's text: `{ line, rule, text }`. */
export function lintCliDocument(file, text) {
  const problems = [], lines = text.split('\n'), markdown = file.endsWith('.md');
  let section = null;
  const report = (index, rule) => problems.push({ file, line: index + 1, rule, text: lines[index].trim().slice(0, 200) });
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (markdown && line.includes(OPEN)) {
      if (section) report(index, 'nested npm-route section');
      section = { start: index, node24: false };
    }
    for (const claim of NODE_22_CLAIMS) if (claim.test(line)) report(index, 'claims Node 22 support (the minimum is Node 24)');
    if (section) { if (/\bNode(?:\.js)?\s*(?:v)?24\b/iu.test(line)) section.node24 = true; }
    else for (const { name, pattern } of NPM_CLI_PATTERNS) if (pattern.test(line))
      report(index, `runs the CLI through npm or Node (${name}) outside an npm-route section; use the tendril binary`);
    if (markdown && line.includes(CLOSE)) {
      if (!section) report(index, 'npm-route section closed without being opened');
      else if (!section.node24) report(section.start, 'npm-route section does not name Node 24');
      section = null;
    }
  }
  if (section) report(section.start, 'npm-route section is never closed');
  return problems;
}

export function lintCliDocuments(root) {
  return cliDocumentFiles(root).flatMap(file => lintCliDocument(file, readFileSync(join(root, file), 'utf8')));
}
