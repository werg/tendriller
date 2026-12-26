import { parse } from 'acorn';

/**
 * The bare SDK specifiers a module imports when it runs, read with the parser the page build links
 * with (tools/cli/lib/wasm-page-build.ts): a type named in a comment is not an import.
 */
export function bareImports(code: string): string[] {
  const found: string[] = [];
  const stack: unknown[] = [parse(code, { ecmaVersion: 'latest', sourceType: 'module' })];
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (
      'type' in node &&
      'source' in node &&
      (node.type === 'ImportExpression' ||
        node.type === 'ImportDeclaration' ||
        node.type === 'ExportAllDeclaration' ||
        node.type === 'ExportNamedDeclaration')
    ) {
      const spec =
        node.source && typeof node.source === 'object' && 'value' in node.source
          ? node.source.value
          : null;
      if (typeof spec === 'string' && /^@(?:tendriller|chronolog)\//u.test(spec)) {
        found.push(spec);
      }
    }
    stack.push(...Object.values(node));
  }
  return found;
}
