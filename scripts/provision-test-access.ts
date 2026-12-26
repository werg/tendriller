// Create a dedicated sample account and retain its reusable private access link.
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { createRequire } from 'node:module';
import { readReviewAccess } from './review/access.ts';
import { confirmBuildIdentityKept, readBuildIdentity } from './build-identity.ts';

interface TestAccessRecord {
  origin: string;
  accountId: string;
  tokenSha256: string;
  expiresAt: number;
  url: string;
}

interface WranglerRawConfig {
  rawConfig: {
    vars: { PUBLIC_BASE: string };
  };
}

const { values } = parseArgs({
  options: {
    config: { type: 'string' },
    output: { type: 'string' },
    days: { type: 'string', default: '30' },
    renew: { type: 'boolean', default: false },
    revoke: { type: 'boolean', default: false },
  },
});
if (!values.config || !values.output) {
  throw Error('Pass --config server/wrangler.<environment>.jsonc --output /private/path/test-access.json [--days 30] [--renew | --revoke]');
}
if (values.renew && values.revoke) throw Error('Choose renew or revoke, not both');
const days = Number(values.days);
if (!Number.isInteger(days) || days < 1 || days > 90) throw Error('Choose 1 to 90 days');
const configPath = resolve(values.config);
const output = resolve(values.output);
const wrangler = createRequire(import.meta.url)('wrangler') as { experimental_readRawConfig(opts: { config: string }): WranglerRawConfig };
const { rawConfig } = wrangler.experimental_readRawConfig({ config: configPath });
const origin = rawConfig.vars.PUBLIC_BASE;
if (new URL(origin).origin !== origin || !origin.startsWith('https://')) throw Error('Choose an HTTPS service deployment');
const run = (args: string[], input?: string): void => {
  const result = spawnSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', ...args, '--config', configPath],
    { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
  if (result.status !== 0) throw Error('Wrangler failed. No credentials were printed. Check deployment access and retry with the same private output file.');
};
let record: TestAccessRecord;
try {
  record = JSON.parse(readFileSync(output, 'utf8')) as TestAccessRecord;
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || values.revoke) throw error;
  const token = randomBytes(32).toString('base64url');
  record = {
    origin,
    accountId: 'test_' + randomBytes(16).toString('hex'),
    tokenSha256: createHash('sha256').update(token).digest('hex'),
    expiresAt: Date.now() + days * 86400000,
    url: `${origin}/auth/test#token=${token}`,
  };
  mkdirSync(dirname(output), { recursive: true, mode: 0o700 });
  writeFileSync(output, JSON.stringify(record, null, 2) + '\n', { mode: 0o600, flag: 'wx', flush: true });
}
if (record.origin !== origin || !/^test_[a-f0-9]{32}$/.test(record.accountId) || !/^[a-f0-9]{64}$/.test(record.tokenSha256) ||
    !Number.isSafeInteger(record.expiresAt)) throw Error('Private record does not match this deployment');
readReviewAccess(output); // Validate the saved credential binding before changing the remote account.
if (values.revoke) {
  run(['secret', 'bulk'], JSON.stringify({ TEST_ACCESS_JSON: null }));
  run(['d1', 'execute', 'ACCOUNTS', '--remote', '--command', `DELETE FROM sessions WHERE account_id='${record.accountId}';
    UPDATE accounts SET suspended_at=${Date.now()} WHERE id='${record.accountId}';
    UPDATE integration_oauth_grants SET revoked_at=${Date.now()} WHERE account_id='${record.accountId}' AND revoked_at IS NULL;`]);
  console.log('Test access revoked, including its browser sessions and OAuth grants.');
} else {
  if (values.renew) {
    record.expiresAt = Date.now() + days * 86400000;
    writeFileSync(output, JSON.stringify(record, null, 2) + '\n', { mode: 0o600, flush: true });
  }
  if (record.expiresAt <= Date.now()) throw Error('Saved test access expired. Renew the same dedicated account with --renew, or revoke and create a new one.');
  const now = Date.now();
  const id = record.accountId;
  run(['d1', 'execute', 'ACCOUNTS', '--remote', '--command', `
    INSERT INTO accounts(id,created_at,email) VALUES('${id}',${now},'${id}@example.invalid') ON CONFLICT(id) DO NOTHING;
    INSERT INTO identities(provider,subject,account_id,login,email,created_at)
      VALUES('test','${id}','${id}','Sample account','${id}@example.invalid',${now}) ON CONFLICT(provider,subject) DO NOTHING;
    INSERT INTO identity_emails(provider,subject,email) VALUES('test','${id}','${id}@example.invalid') ON CONFLICT DO NOTHING;`]);
  // `secret bulk` deploys a new version of the same code: it must keep the build the host reports
  const build = await readBuildIdentity(origin);
  run(['secret', 'bulk'], JSON.stringify({ TEST_ACCESS_JSON: JSON.stringify({
    accountId: id, tokenSha256: record.tokenSha256, expiresAt: record.expiresAt,
  }) }));
  await confirmBuildIdentityKept(origin, build);
  console.log(`Test account provisioned. Private link saved in ${output}. Expires ${new Date(record.expiresAt).toISOString()}.`);
}
