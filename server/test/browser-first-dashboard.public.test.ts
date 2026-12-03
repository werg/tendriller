import { describe, expect, it } from 'vitest';
import { renderRecoveryBody } from '../src/accounts/keys';

describe('Home Recovery UI (legacy dashboard removed)', () => {
  it('omits ?classic=1 and agent-less creation forms while offering archived Home restore and confirmations', () => {
    const rendered = renderRecoveryBody({
      reason: 'archived',
      homes: {
        account: { id: 'aaaaaaaaaaaa', name: 'My Home', bare_url: 'https://home-a.tendriller.example/', subdomain: null, updated_at: Date.now() },
        orgs: [],
      },
      activePages: [{ id: 'bbbbbbbbbbbb', name: 'Research Notes' }],
      homeArchived: true,
    });
    expect(rendered.body).not.toContain('classic=1');
    expect(rendered.body).not.toContain('Classic page list');
    expect(rendered.body).not.toContain('action="/dashboard/pages/new"');
    expect(rendered.body).toContain('action="/dashboard/recovery/restore"');
    expect(rendered.body).toContain('Restore my archived Home');
    expect(rendered.body).toContain('href="/connections"');
    expect(rendered.body).toContain('data-confirm=');
  });
});
