import { env } from 'cloudflare:workers';
import { expect, it } from 'vitest';
import { FEEDBACK_PER_AUTHOR_PER_HOUR, recordAgentFeedback } from '../src/feedback';

const report = (n: number) => ({ kind: 'bug', severity: 'low', title: `Report ${n}`, description: 'Something small' });

it('files every report an author sends within the hourly bound, refuses the one past it, and leaves others unaffected', async () => {
  const filed = await Promise.all(Array.from({ length: FEEDBACK_PER_AUTHOR_PER_HOUR }, (_, n) =>
    recordAgentFeedback(env, report(n), { surface: 'api', author: 'acct_feedback_busy' })));
  expect(filed).toHaveLength(FEEDBACK_PER_AUTHOR_PER_HOUR);
  await expect(recordAgentFeedback(env, report(999), { surface: 'api', author: 'acct_feedback_busy' }))
    .rejects.toMatchObject({ status: 429 });
  const { n } = (await env.ACCOUNTS.prepare('SELECT COUNT(*) AS n FROM agent_feedback WHERE author = ?').bind('acct_feedback_busy').first<{ n: number }>())!;
  expect(n).toBe(FEEDBACK_PER_AUTHOR_PER_HOUR);
  // Another author, and the operator's token, file as usual
  await expect(recordAgentFeedback(env, report(1), { surface: 'api', author: 'acct_feedback_quiet' })).resolves.toMatchObject({ title: 'Report 1' });
  await expect(recordAgentFeedback(env, report(2), { surface: 'api', author: 'admin_token' })).resolves.toMatchObject({ title: 'Report 2' });
});
