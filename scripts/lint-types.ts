#!/usr/bin/env node
/**
 * Zero-dependency TypeScript Compiler API type-aware linter (TypeScript 7 `typescript/unstable/sync`).
 *
 * Loads the repository's tsconfig projects (`contract/tsconfig.json`, `runtime/tsconfig.json`,
 * `server/tsconfig.json` by default, plus `docs/tutorial/tsconfig.check.json` and
 * `tsconfig.tools.json` with `--all`, or custom configs with `--projects ...`) in a single
 * compiler snapshot and enforces:
 *   - no-floating-promises
 *   - await-thenable
 *   - no-base-to-string
 *   - no-explicit-any
 *   - no-suppression
 */
import { relative, resolve } from 'node:path';
import {
  API,
  SignatureKind,
  TypeFlags,
  type Checker,
  type Type,
} from 'typescript/unstable/sync';
import {
  SyntaxKind,
  isAwaitExpression,
  isBinaryExpression,
  isCallExpression,
  isConditionalExpression,
  isExpressionStatement,
  isIdentifier,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isTaggedTemplateExpression,
  isTemplateExpression,
  isTypeParameterDeclaration,
  isVoidExpression,
  type Expression,
  type Node,
  type SourceFile,
} from 'typescript/unstable/ast';
import { ALLOWED_PROD_ANY } from './check-ts-hygiene.ts';

const root = resolve(import.meta.dirname, '..');

const DEFAULT_CONFIGS = [
  'contract/tsconfig.json',
  'runtime/tsconfig.json',
  'server/tsconfig.json',
] as const;

const EXTRA_CONFIGS = [
  'docs/tutorial/tsconfig.check.json',
  'tsconfig.tools.json',
] as const;

interface Violation {
  readonly file: string;
  readonly line: number;
  readonly col: number;
  readonly rule: string;
  readonly message: string;
}

const SAFE_PRIMITIVE_FLAGS =
  TypeFlags.Any
  | TypeFlags.Unknown
  | TypeFlags.Never
  | TypeFlags.Primitive;

const SAFE_BUILTIN_NAMES: ReadonlySet<string> = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'URIError',
  'EvalError',
  'AggregateError',
  'DOMException',
  'URL',
  'URLSearchParams',
  'RegExp',
  'Date',
  'String',
  'Number',
  'Boolean',
  'BigInt',
  'Symbol',
]);

const ASSIGNMENT_OPS: ReadonlySet<SyntaxKind> = new Set([
  SyntaxKind.EqualsToken,
  SyntaxKind.BarBarEqualsToken,
  SyntaxKind.AmpersandAmpersandEqualsToken,
  SyntaxKind.QuestionQuestionEqualsToken,
]);

const LOGICAL_OPS: ReadonlySet<SyntaxKind> = new Set([
  SyntaxKind.AmpersandAmpersandToken,
  SyntaxKind.BarBarToken,
  SyntaxKind.QuestionQuestionToken,
]);

const NODE_TEST_FUNCTIONS: ReadonlySet<string> = new Set([
  'test',
  'describe',
  'it',
  'before',
  'after',
  'beforeEach',
  'afterEach',
]);

const NODE_TEST_MODIFIERS: ReadonlySet<string> = new Set([
  'skip',
  'only',
  'todo',
]);

const SUPPRESSION_RE = /(?:^|\n)[ \t]*(?:\/\/|\/\*)[ \t]*(@ts-(?:ignore|nocheck))\b/g;
const IS_TEST_RE = /(?:^|\/)test\/|\.(?:test|spec)\.ts$/u;

/** Cleaned test suites held to zero explicit `any` (mirrors `scripts/check-ts-hygiene.ts`). */
const TEST_ANY_CEILING: ReadonlyMap<string, number> = new Map([
  ['contract/test/', 0],
  ['runtime/test/', 0],
  ['test/e2e/', 0],
  ['scripts/test/browser/', 0],
]);

function anyLimitForFile(relFile: string): number {
  if (!IS_TEST_RE.test(relFile)) {
    return ALLOWED_PROD_ANY.get(relFile) ?? 0;
  }
  for (const [prefix, limit] of TEST_ANY_CEILING) {
    if (relFile.startsWith(prefix)) return limit;
  }
  return Number.POSITIVE_INFINITY;
}

function parseConfigPaths(argv: readonly string[]): string[] {
  const explicit: string[] = [];
  let includeAll = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === '--all') {
      includeAll = true;
    } else if (arg === '--projects') {
      while (i + 1 < argv.length) {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('-')) break;
        i++;
        for (const part of next.split(',')) {
          if (part.length > 0) explicit.push(part);
        }
      }
    } else if (arg.startsWith('--projects=')) {
      const value = arg.slice('--projects='.length);
      for (const part of value.split(',')) {
        if (part.length > 0) explicit.push(part);
      }
    } else if (!arg.startsWith('-')) {
      explicit.push(arg);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  const relConfigs: readonly string[] =
    explicit.length > 0
      ? explicit
      : includeAll
        ? [...DEFAULT_CONFIGS, ...EXTRA_CONFIGS]
        : DEFAULT_CONFIGS;

  return relConfigs.map(cfg => resolve(root, cfg));
}

function isCallableType(type: Type, checker: Checker): boolean {
  if (type.isUnionType()) {
    return type.getTypes().some(part => isCallableType(part, checker));
  }
  return checker.getSignaturesOfType(type, SignatureKind.Call).length > 0;
}

function isPromiseLike(type: Type, checker: Checker, seen: Set<number>): boolean {
  if (seen.has(type.id)) return false;
  seen.add(type.id);

  if (type.isErrorType()) return false;
  if ((type.flags & (TypeFlags.Any | TypeFlags.Unknown | TypeFlags.Never)) !== 0) return false;

  if (type.isUnionType()) {
    return type.getTypes().some(part => isPromiseLike(part, checker, seen));
  }
  if (type.isIntersectionType()) {
    return type.getTypes().some(part => isPromiseLike(part, checker, seen));
  }
  if ((type.flags & TypeFlags.TypeParameter) !== 0) {
    const constraint = checker.getBaseConstraintOfType(type);
    return constraint ? isPromiseLike(constraint, checker, seen) : false;
  }

  const thenSym = checker.getPropertyOfType(type, 'then');
  if (!thenSym) return false;
  const thenType = checker.getTypeOfSymbol(thenSym);
  if (!thenType) return false;
  return isCallableType(thenType, checker);
}

function isAwaitable(type: Type, checker: Checker, seen: Set<number>): boolean {
  if (seen.has(type.id)) return true;
  seen.add(type.id);

  if (type.isErrorType()) return true;
  if ((type.flags & (TypeFlags.Any | TypeFlags.Unknown | TypeFlags.Never)) !== 0) return true;

  if (type.isUnionType()) {
    return type.getTypes().some(part => isAwaitable(part, checker, seen));
  }
  if (type.isIntersectionType()) {
    return type.getTypes().some(part => isAwaitable(part, checker, seen));
  }
  if ((type.flags & TypeFlags.TypeParameter) !== 0) {
    const constraint = checker.getBaseConstraintOfType(type);
    return constraint ? isAwaitable(constraint, checker, seen) : true;
  }

  return isPromiseLike(type, checker, new Set());
}

function isNodeTestRegistrationCall(expr: Expression): boolean {
  if (!isCallExpression(expr)) return false;
  const callee = expr.expression;
  if (isIdentifier(callee)) {
    return NODE_TEST_FUNCTIONS.has(callee.text);
  }
  if (isPropertyAccessExpression(callee)) {
    if (!NODE_TEST_MODIFIERS.has(callee.name.text)) return false;
    if (isIdentifier(callee.expression)) {
      return NODE_TEST_FUNCTIONS.has(callee.expression.text);
    }
  }
  return false;
}

function isHandledPromiseExpression(expr: Expression): boolean {
  let current = expr;
  while (isParenthesizedExpression(current)) {
    current = current.expression;
  }

  if (isVoidExpression(current) || isAwaitExpression(current)) {
    return true;
  }

  if (isNodeTestRegistrationCall(current)) {
    return true;
  }

  if (isBinaryExpression(current)) {
    const op = current.operatorToken.kind;
    if (ASSIGNMENT_OPS.has(op)) return true;
    if (LOGICAL_OPS.has(op)) return isHandledPromiseExpression(current.right);
  }

  if (isConditionalExpression(current)) {
    return isHandledPromiseExpression(current.whenTrue)
      && isHandledPromiseExpression(current.whenFalse);
  }

  if (isCallExpression(current) && isPropertyAccessExpression(current.expression)) {
    const name = current.expression.name.text;
    if (name === 'catch') return true;
    if (name === 'then' && current.arguments.length >= 2) return true;
  }

  return false;
}

function isSafeToString(type: Type, checker: Checker, seen: Set<number>): boolean {
  if (seen.has(type.id)) return true;
  seen.add(type.id);

  if (type.isErrorType()) return true;
  if ((type.flags & SAFE_PRIMITIVE_FLAGS) !== 0) return true;

  if (type.isUnionType()) {
    return type.getTypes().every(part => isSafeToString(part, checker, seen));
  }
  if (type.isIntersectionType()) {
    return type.getTypes().some(part => isSafeToString(part, checker, seen));
  }
  if ((type.flags & TypeFlags.TypeParameter) !== 0) {
    const constraint = checker.getBaseConstraintOfType(type);
    return constraint ? isSafeToString(constraint, checker, seen) : true;
  }
  if ((type.flags & TypeFlags.NonPrimitive) !== 0) {
    return false;
  }
  if (checker.isArrayType(type) || checker.isTupleType(type)) {
    return true;
  }

  const symName = type.getSymbol()?.name;
  if (symName && SAFE_BUILTIN_NAMES.has(symName)) {
    return true;
  }

  const toStringSym = checker.getPropertyOfType(type, 'toString');
  if (!toStringSym) return false;
  const parent = toStringSym.getParent();
  if (parent && parent.name !== 'Object') return true;
  return false;
}

function lintSourceFile(
  sf: SourceFile,
  checker: Checker,
  report: (violation: Violation) => void,
): void {
  const relFile = relative(root, sf.fileName);
  const anyLimit = anyLimitForFile(relFile);
  let anyCount = 0;

  const addViolation = (pos: number, rule: string, message: string): void => {
    const { line, character } = sf.getLineAndCharacterOfPosition(pos);
    report({ file: relFile, line: line + 1, col: character + 1, rule, message });
  };

  for (const match of sf.text.matchAll(SUPPRESSION_RE)) {
    const directive = match[1] ?? '@ts-ignore';
    const offset = (match.index ?? 0) + match[0].indexOf(directive);
    addViolation(offset, 'no-suppression', `Forbidden TypeScript suppression directive ${directive}`);
  }

  const visit = (node: Node): void => {
    if (node.kind === SyntaxKind.AnyKeyword) {
      const isTypeParamDefault = isTypeParameterDeclaration(node.parent)
        && node.parent.defaultType === node;
      if (!isTypeParamDefault) {
        anyCount++;
        if (anyCount > anyLimit) {
          addViolation(node.getStart(sf), 'no-explicit-any', 'Explicit `any` is forbidden');
        }
      }
    } else if (isExpressionStatement(node)) {
      const expr = node.expression;
      if (!isHandledPromiseExpression(expr)) {
        const type = checker.getTypeAtLocation(expr);
        if (type && isPromiseLike(type, checker, new Set())) {
          addViolation(
            expr.getStart(sf),
            'no-floating-promises',
            'Promise must be awaited, returned, explicitly marked with `void`, or handled with `.catch(...)`/`.then(..., ...)`',
          );
        }
      }
    } else if (isAwaitExpression(node)) {
      const type = checker.getTypeAtLocation(node.expression);
      if (type && !isAwaitable(type, checker, new Set())) {
        addViolation(
          node.getStart(sf),
          'await-thenable',
          `Unexpected \`await\` of non-thenable type \`${checker.typeToString(type)}\``,
        );
      }
    } else if (isTemplateExpression(node) && !isTaggedTemplateExpression(node.parent)) {
      for (const span of node.templateSpans) {
        const type = checker.getTypeAtLocation(span.expression);
        if (type && !isSafeToString(type, checker, new Set())) {
          addViolation(
            span.expression.getStart(sf),
            'no-base-to-string',
            `Template interpolation of object type \`${checker.typeToString(type)}\` without a custom \`toString()\``,
          );
        }
      }
    }

    node.forEachChild(visit);
  };

  visit(sf);
}

function main(): void {
  const configFiles = parseConfigPaths(process.argv.slice(2));
  const api = new API({ cwd: root });
  const seenKeys = new Set<string>();
  const violations: Violation[] = [];
  const checkedFiles = new Set<string>();

  try {
    const snapshot = api.updateSnapshot({ openProjects: configFiles });
    try {
      for (const configPath of configFiles) {
        const project = snapshot.getProject(configPath);
        if (!project) {
          throw new Error(`Failed to open tsconfig project: ${relative(root, configPath)}`);
        }
        const { program, checker } = project;
        for (const fileName of program.getSourceFileNames()) {
          const sf = program.getSourceFile(fileName);
          if (!sf || sf.isDeclarationFile) continue;
          if (program.isSourceFileDefaultLibrary(sf) || program.isSourceFileFromExternalLibrary(sf)) continue;
          const rel = relative(root, sf.fileName);
          if (rel.startsWith('..')) continue;
          checkedFiles.add(rel);
          lintSourceFile(sf, checker, v => {
            const key = `${v.file}:${v.line}:${v.col}:${v.rule}`;
            if (!seenKeys.has(key)) {
              seenKeys.add(key);
              violations.push(v);
            }
          });
        }
      }
    } finally {
      snapshot.dispose();
    }
  } finally {
    api.close();
  }

  if (violations.length > 0) {
    violations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.col - b.col);
    console.error(`lint-types FAILED (${violations.length} violation(s) across ${checkedFiles.size} files):`);
    for (const v of violations) {
      console.error(`  ${v.file}:${v.line}:${v.col} [${v.rule}] ${v.message}`);
    }
    process.exit(1);
  }

  console.log(`lint-types ok (${checkedFiles.size} files checked across ${configFiles.length} tsconfigs, 0 violations)`);
}

main();
