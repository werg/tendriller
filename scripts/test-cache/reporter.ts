// A node:test reporter that writes one line per test event that decides a file's outcome to
// the destination the runner gives it (`--test-reporter-destination`). The runner reads them
// back with `fileOutcomes`.

export interface TestEventRecord {
  type: string;
  file: string;
  nesting: number;
  name: string;
  skip: boolean;
  todo: boolean;
  suite: boolean;
  ms: number;
}

export interface NodeTestEvent {
  type: string;
  data: {
    file?: string;
    nesting: number;
    name: string;
    skip?: boolean | string;
    todo?: boolean | string;
    details?: {
      type?: string;
      duration_ms?: number;
    };
  };
}

export type FileOutcomeStatus = 'passed' | 'failed' | 'no-tests';

export interface FileOutcome {
  passed: number;
  failed: number;
  skipped: number;
  ms: number;
  status: FileOutcomeStatus;
}

export default async function* testCacheReporter(source: AsyncIterable<NodeTestEvent>): AsyncGenerator<string> {
  for await (const event of source) {
    if (!['test:pass', 'test:fail', 'test:complete'].includes(event.type)) continue;
    const { file, nesting, name, skip, todo, details } = event.data;
    if (!file) continue;
    const record: TestEventRecord = {
      type: event.type,
      file,
      nesting,
      name,
      skip: Boolean(skip),
      todo: Boolean(todo),
      suite: details?.type === 'suite',
      ms: details?.duration_ms ?? 0,
    };
    yield JSON.stringify(record) + '\n';
  }
}

/**
 * Per absolute file path: `{ passed, failed, skipped, ms, status }`. A file passes when at least one
 * test ran and passed and none failed. The runner reports a whole file that crashed or had no
 * tests as one event named after the file; it counts as a failure or as no evidence.
 */
export function fileOutcomes(text: string): Map<string, FileOutcome> {
  const files = new Map<string, FileOutcome>();
  for (const line of text.split('\n')) {
    if (!line) continue;
    let event: TestEventRecord;
    try { event = JSON.parse(line) as TestEventRecord; } catch { continue; }
    let outcome = files.get(event.file);
    if (!outcome) {
      outcome = { passed: 0, failed: 0, skipped: 0, ms: 0, status: 'no-tests' };
      files.set(event.file, outcome);
    }
    // The runner names the file-level event after the path it was given (relative or absolute).
    const synthetic = event.nesting === 0 && (event.name === event.file || event.file.endsWith('/' + event.name));
    if (event.type === 'test:complete') { if (synthetic) outcome.ms = event.ms; continue; }
    if (event.type === 'test:fail') { if (!event.todo) outcome.failed += 1; continue; }
    // A describe() block reports a pass of its own even when every test inside it was skipped; only tests are evidence.
    if (synthetic || event.suite) continue;
    if (event.skip || event.todo) outcome.skipped += 1; else outcome.passed += 1;
  }
  for (const outcome of files.values()) {
    outcome.status = outcome.failed > 0 ? 'failed' : outcome.passed > 0 ? 'passed' : 'no-tests';
  }
  return files;
}
