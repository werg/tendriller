// The Node this CLI runs on when installed from npm. The standalone `tendril` binary carries its own pinned Node, so this
// only refuses an npm install on an older Node, before anything else loads, with a message naming what to do instead.
// Keep this module free of imports: it must load on any Node old enough to need refusing.

export const MINIMUM_NODE_MAJOR = 24;
export const BINARY_INSTALL_GUIDE = 'https://tendriller.dev/docs/tools/CLI.md#install';

/** The refusal for this Node version, or null when it is supported (Bun and Deno report their own compatibility version). */
export function nodeVersionProblem(version = process.versions.node, command = 'tendril', { otherRuntime = Boolean(process.versions.bun || /** @type {{ Deno?: unknown }} */ (globalThis).Deno) } = {}) {
  if (otherRuntime) return null;
  const major = Number.parseInt(String(version).replace(/^v/u, '').split('.')[0], 10);
  if (Number.isInteger(major) && major >= MINIMUM_NODE_MAJOR) return null;
  return {
    code: 'node_unsupported',
    message: `${command} needs Node ${MINIMUM_NODE_MAJOR} or newer when installed with npm; this is Node ${version}. ` +
      `Install the standalone tendril binary instead (it carries its own Node): ${BINARY_INSTALL_GUIDE}, ` +
      `or upgrade Node to ${MINIMUM_NODE_MAJOR}+ and reinstall the kit.`,
    node: String(version), required: `>=${MINIMUM_NODE_MAJOR}`,
  };
}

/** Exit with the CLI's JSON error shape when this Node is too old. */
export function requireSupportedNode(command = 'tendril') {
  const problem = nodeVersionProblem(process.versions.node, command);
  if (!problem) return;
  process.stderr.write(JSON.stringify({ error: problem }) + '\n');
  process.exit(1);
}
