// Expected output is independent of the writer and each replica.
export interface ShellExpected {
  command: string;
  stdout: string | RegExp;
  stderr: string | RegExp;
  exitCode: number;
}

export interface ShellCase {
  name: string;
  expected: ShellExpected;
}

export interface ShellReceipt {
  operationId?: string;
  result?: {
    exitCode?: number;
    stdout?: string;
    stderr?: string;
  };
}

export function shellCases(id: string, run: number | string): ShellCase[] {
  const marker = id + '-' + run;
  const file = marker + '.txt';
  const raw: Array<[string, string, string | RegExp, number?, (string | RegExp)?]> = [
    ['echo', 'echo ' + marker, marker + '\n'],
    ['pwd', 'pwd', '/mnt/shared\n'],
    ['ls', 'ls', /^sales\.csv$/m],
    ['read', 'cat sales.csv', /^APAC,CAS Vault,3100,14$/m],
    ['pipeline', 'cat sales.csv | head -n 2', 'region,product,revenue,units\nNA,Wasm Edge,4200,35\n'],
    ['write', 'echo ' + marker + ' > ' + file, ''],
    ['append', 'echo more >> ' + file, ''],
    ['readback', 'cat ' + file, marker + '\nmore\n'],
    ['remove', 'rm ' + file, ''],
    ['missing', 'cat ' + file, '', 1, /No such file|not found/i],
    ['recovery', 'echo recovered', 'recovered\n'],
  ];
  return raw.map(([name, command, stdout, exitCode = 0, stderr = '']) => ({
    name,
    expected: { command, stdout, stderr, exitCode },
  }));
}

export function checkShell(receipt: ShellReceipt | null | undefined, operationId: string, expected: ShellExpected): void {
  if (receipt?.operationId !== operationId || receipt.result?.exitCode !== expected.exitCode) {
    throw Error('Unexpected receipt or exit code for ' + expected.command + ' (' + receipt?.result?.exitCode + ')');
  }
  for (const key of ['stdout', 'stderr'] as const) {
    const actual = receipt.result[key]?.replaceAll('\r\n', '\n');
    const match = expected[key];
    if (typeof actual !== 'string' || !(match instanceof RegExp ? match.test(actual) : match === actual)) {
      throw Error('Unexpected ' + key + ' for ' + expected.command + ' ' + JSON.stringify(actual?.slice(0, 200)));
    }
  }
}
