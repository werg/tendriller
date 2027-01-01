import assert from 'node:assert/strict';
import { cpSync, appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { RELAY_CORE, relayCoreDrift } from '../relay-core.ts';
import { tempDir } from './helpers/temp-dir.ts';

test("the relay's core is as it was copied from Chronolog", () => {
  assert.deepEqual(relayCoreDrift(), []);
});

test('a file that is changed or added here is noticed', t => {
  const directory = join(tempDir(t, 'relay-core-'), 'relay');
  cpSync(RELAY_CORE, directory, { recursive: true });
  appendFileSync(join(directory, 'rules.ts'), '// changed\n');
  writeFileSync(join(directory, 'more.ts'), '');
  const drift = relayCoreDrift(undefined, directory);
  assert.equal(drift.length, 2);
  assert.match(drift.join('\n'), /more\.ts is not Chronolog's\nrules\.ts was changed here/u);
});
