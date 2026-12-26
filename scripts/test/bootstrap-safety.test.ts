import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, symlinkSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { packTarGz } from '../../contract/archive.ts';
import { tempDir } from './helpers/temp-dir.ts';

const script = new URL('../tendriller-bootstrap.mjs', import.meta.url);

interface BootstrapReport {
  readiness: string;
  retainedExistingIdentity: boolean;
  [key: string]: unknown;
}

test('copied standalone bootstrap rejects unsafe archives and never infers initialized app from retained files', (t) => {
  const root = tempDir(t, 'bootstrap-safety-');
  const standalone = join(root, 'bootstrap.mjs');
  copyFileSync(script, standalone);
  const project = join(root, 'project');
  mkdirSync(join(project, '.tendriller/agent'), { recursive: true });
  writeFileSync(join(project, '.tendriller/agent/credential.json'), '{}');
  const archive = join(root, 'kit.tgz');
  const run = (): { code: number | null; report: BootstrapReport } => {
    const result = spawnSync(process.execPath, [standalone, '--archive-file', archive, '--project', project], { encoding: 'utf8', timeout: 5000 });
    assert.equal(result.error, undefined);
    return { code: result.status, report: JSON.parse(result.stdout) as BootstrapReport };
  };
  writeFileSync(archive, packTarGz([{ path: 'README.md', bytes: 'kit' }]));
  const good = run();
  assert.equal(good.code, 0);
  assert.equal(good.report.readiness, 'project_prepared');
  assert.equal('profile' in good.report, false);
  assert.equal(good.report.retainedExistingIdentity, true);
  const outside = join(root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'file'), 'original');
  symlinkSync(outside, join(project, 'nested'), 'dir');
  writeFileSync(archive, packTarGz([{ path: 'nested/file', bytes: 'bad' }]));
  assert.equal(run().code, 3);
  assert.equal(readFileSync(join(outside, 'file'), 'utf8'), 'original');
  const tar = gunzipSync(packTarGz([{ path: 'README.md', bytes: 'kit' }]));
  writeFileSync(archive, gzipSync(tar.subarray(0, 513)));
  assert.equal(run().code, 3);
});
