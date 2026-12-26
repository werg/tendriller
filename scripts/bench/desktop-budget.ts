// Milliseconds from the start of submission. Cold means the first run on
// these connections. A step override takes precedence over the run defaults.
export type BudgetMetrics = Record<string, number>;

export interface DesktopBudgetSpec {
  regular: BudgetMetrics;
  cold: BudgetMetrics | undefined;
  steps: Record<string, BudgetMetrics> | undefined;
  setup: BudgetMetrics | undefined;
}

export interface DesktopBudgetReport {
  runs: Array<{ name: string; run: number; [metric: string]: unknown }>;
  [metric: string]: unknown;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function requireMap(value: unknown): asserts value is Record<string, unknown> {
  if (!isObject(value) || !Object.keys(value).length) throw Error('Expected a nonempty desktop budget object');
}

export function desktopBudget(input: unknown, peers: unknown): DesktopBudgetSpec {
  requireMap(input);
  const metrics = (row: unknown, setup = false): BudgetMetrics => {
    requireMap(row);
    const out: BudgetMetrics = {};
    for (const [key, limit] of Object.entries(row)) {
      const allowed = setup
        ? ['attachMs', 'connectMs']
        : ['handoffMs', 'cliExitMs', 'submitMs', 'materializedMs', 'writerMs', 'p95Ms', 'lastMs'];
      if (!allowed.includes(key) || typeof limit !== 'number' || !Number.isFinite(limit) || limit < 0) {
        throw Error('Invalid desktop budget for ' + key);
      }
      if (!peers && ['connectMs', 'p95Ms', 'lastMs'].includes(key)) throw Error(key + ' budget requires readers');
      out[key] = limit;
    }
    return out;
  };
  const { cold, steps, setup, ...regular } = input;
  const parsedRegular = Object.keys(regular).length ? metrics(regular) : {};
  const parsedSetup = setup !== undefined ? metrics(setup, true) : undefined;
  const parsedCold = cold !== undefined ? metrics(cold) : undefined;
  let parsedSteps: Record<string, BudgetMetrics> | undefined;
  if (steps !== undefined) {
    requireMap(steps);
    parsedSteps = {};
    for (const [name, step] of Object.entries(steps)) parsedSteps[name] = metrics(step);
  }
  return { regular: parsedRegular, cold: parsedCold, steps: parsedSteps, setup: parsedSetup };
}

export function desktopFailures(
  report: DesktopBudgetReport,
  { regular, cold, steps, setup }: DesktopBudgetSpec,
): string[] {
  if (!report.runs.length) throw Error('Budget has no samples');
  const failures: string[] = [];
  let checks = 0;
  function compare(label: string, row: Record<string, unknown>, limits: BudgetMetrics): void {
    for (const [key, limit] of Object.entries(limits)) {
      const value = row[key];
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw Error(label + ' missing ' + key);
      if (value > limit) failures.push(label + ' ' + key + ' ' + value + ' > ' + limit);
      checks++;
    }
  }
  if (setup) compare('setup', report, setup);
  for (const row of report.runs) {
    compare(row.name + ' run ' + row.run, row, {
      ...regular,
      ...(row.run === 1 ? cold : undefined),
      ...steps?.[row.name],
    });
  }
  if (!checks) throw Error('No matching desktop budget for these samples');
  return failures;
}
