import { openApproval } from '@chronolog/peer-session/approval';
import { createSourceRepo } from '@tendriller/core/source';
import { errorMessage } from '@tendriller/kit/helpers/access-feedback';

type SourceSession = Parameters<typeof createSourceRepo>[0];
type MergeReview = Parameters<ReturnType<typeof createSourceRepo>['mergeMain']>[0];

type NodeProps<K extends keyof HTMLElementTagNameMap> = Partial<HTMLElementTagNameMap[K]> & {
  role?: string;
  autocomplete?: string;
};

function node<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text: string,
  props: NodeProps<K> = {},
): HTMLElementTagNameMap[K] {
  return Object.assign(document.createElement(tag), { textContent: text, ...props });
}

/** The approval window of this host: on an origin of its own if the host has one, else on the service's. */
const defaultWindowUrl = (): string => new URL('/passkey/approve', window.__TENDRIL__?.approvalOrigin ?? location.origin).href;

/** Validate the approval window URL (default: this host's). */
function resolveApprovalUrl(raw: string): string {
  const value = raw.trim() || defaultWindowUrl();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw Error('Enter a valid approval window URL (e.g. https://service.example/passkey/approve).');
  }
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw Error('The approval window URL must use HTTPS.');
  }
  return url.href;
}

export async function renderRepositories(root: HTMLElement, session: SourceSession): Promise<void> {
  const card = node('section', '', { className: 'ds-card' });
  const result = node('p', '', { role: 'status' });
  const select = node('select', '');
  const actions = node('div', '');
  const input = (
    label: string,
    placeholder: string,
    initialValue = '',
    container: HTMLElement = actions,
  ): HTMLInputElement => {
    const field = node('input', '', { placeholder, autocomplete: 'off', value: initialValue });
    const row = node('label', label + ' ');
    row.append(field);
    container.append(row, node('br', ''));
    return field;
  };
  const button = (
    text: string,
    run: () => Promise<unknown>,
    container: HTMLElement = actions,
  ): HTMLButtonElement => {
    const btn = node('button', text, { type: 'button', className: 'ds-btn' });
    btn.onclick = async () => {
      btn.disabled = true;
      select.disabled = true;
      result.textContent = 'Working…';
      try {
        await run();
      } catch (e) {
        result.textContent = errorMessage(e) ?? String(e);
      } finally {
        btn.disabled = false;
        select.disabled = false;
      }
    };
    container.append(btn);
    return btn;
  };
  const heading = node('label', 'Repository ');
  heading.append(select);
  card.append(node('h2', 'Protected merges & passkey approvals'), heading, actions, result);
  root.replaceChildren(card);

  async function load(): Promise<void> {
    actions.replaceChildren();
    result.textContent = '';
    const topic = select.value;
    const repo = createSourceRepo(session, { topic });
    const [info, approvalState, summary] = await Promise.all([
      repo.repositoryInfo(),
      repo.approval(),
      repo.summary(),
    ]);
    if (topic !== select.value) return;

    const defaultBranch = summary.defaultBranch || 'main';
    const log = node('p', `Log ${info.logId} · default branch ${defaultBranch}`);
    log.style.overflowWrap = 'anywhere';
    actions.append(log);

    const windowUrlInput = input('Approval window URL', defaultWindowUrl(), defaultWindowUrl());

    if (!approvalState.guarded) {
      actions.append(node(
        'p',
        `Require a passkey approval in ${new URL(defaultWindowUrl()).pathname} for every merge into ${defaultBranch}, `
        + `default-branch change, or program rebind on ${topic}. Other branches remain writable by normal writers.`,
      ));
      const twoKeyRow = node('label', ' ');
      const twoKeyCheck = node('input', '', { type: 'checkbox' });
      twoKeyRow.prepend(twoKeyCheck);
      twoKeyRow.append('Require two keys (passkey + signing device)');
      actions.append(twoKeyRow, node('br', ''));

      button(`Protect ${defaultBranch} with passkey`, async () => {
        const need = twoKeyCheck.checked ? 2 : 1;
        // What every protected repository shares changes only with an approval, like the rest of their rules
        const shared = approvalState.shared;
        const approved = shared && (shared.origin !== location.origin || (shared.need ?? 1) !== need)
          ? openApproval({ url: resolveApprovalUrl(windowUrlInput.value), object: what => repo.approvalObject(what) })
          : undefined;
        await repo.protectMain({ origin: location.origin, need, ...(approved ? { approved } : {}) });
        await load();
        result.textContent = `Protected ${topic} (${defaultBranch}) with passkey approval${need === 2 ? ' (2 keys)' : ''}.`;
      });
      return;
    }

    const rule = approvalState.rule;
    const ruleSummary = node(
      'p',
      `Protected: merges into ${defaultBranch} require passkey approval from ${rule?.origin ?? location.origin}`
      + (rule?.need === 2 ? ' + a signing device (need: 2).' : '.'),
    );
    actions.append(ruleSummary);

    if (!info.sealed) {
      const sealPanel = node('details', '');
      sealPanel.append(
        node('summary', 'Seal repository program (optional)'),
        node('p', 'Program rebinds already require passkey approval while protected. Sealing freezes the reducer on this topic, routine upgrades included, until an owner of the page ends the rule.'),
      );
      button('Seal repository program', async () => {
        if (!window.confirm(`Freeze the reducer on ${topic}? It gets no upgrades either until an owner of the page ends the rule.`)) {
          result.textContent = '';
          return;
        }
        await repo.sealProgram();
        await load();
        result.textContent = `Sealed ${topic}.`;
      }, sealPanel);
      actions.append(sealPanel);
    }

    const managePanel = node('details', '');
    managePanel.append(
      node('summary', 'Change or remove protection'),
      node('p', 'Changing or removing protection opens the passkey approval window to sign the rule update.'),
    );
    button(rule?.need === 2 ? 'Switch to 1-key passkey approval' : 'Upgrade to 2-key approval (passkey + device)', async () => {
      const nextNeed = rule?.need === 2 ? 1 : 2;
      const approved = openApproval({ url: resolveApprovalUrl(windowUrlInput.value), object: what => repo.approvalObject(what) });
      await repo.protectMain({ origin: rule?.origin ?? location.origin, need: nextNeed, approved });
      await load();
      result.textContent = `Updated ${topic} protection to ${nextNeed}-key approval.`;
    }, managePanel);
    button(`Remove passkey protection on ${topic}`, async () => {
      const approved = openApproval({ url: resolveApprovalUrl(windowUrlInput.value), object: what => repo.approvalObject(what) });
      await repo.unprotectMain({ approved });
      await load();
      result.textContent = `Removed passkey protection on ${topic}.`;
    }, managePanel);
    actions.append(managePanel);

    const from = node('select', '');
    const row = node('label', ' Proposal branch ');
    row.append(from);
    actions.append(row);
    let cursor: string | undefined;
    do {
      const page = await repo.refs({ prefix: 'refs/heads/', cursor });
      for (const { name } of page.refs) {
        if (name !== `refs/heads/${defaultBranch}`) from.append(node('option', name.slice(11), { value: name }));
      }
      cursor = page.cursor ?? undefined;
    } while (cursor);
    if (!from.value) {
      result.textContent = `Push a proposal branch with Git (not ${defaultBranch}), then refresh.`;
      return;
    }

    const details = node('pre', '');
    details.style.whiteSpace = 'pre-wrap';
    details.style.overflowWrap = 'anywhere';
    let review: MergeReview | undefined;

    button('Review changes', async () => {
      approve.disabled = true;
      const proposal = await repo.mergeReview(from.value);
      const commit = await repo.getCommit(proposal.head);
      if (!commit) throw Error('The proposed commit is not on this device yet. Review again.');
      const files = proposal.base
        ? await repo.diff(proposal.base, proposal.head, { limit: 100 })
        : await repo.tree(proposal.head, { limit: 100 });
      const paths = ('changes' in files ? files.changes : files.files).map(
        f => (('status' in f && f.status) || 'added') + '  ' + f.path,
      );
      if (files.cursor) paths.push('More files omitted. Review the full diff in the approval window or Git.');
      if (from.value !== proposal.from) throw Error('Branch changed. Review again.');
      review = proposal;
      details.textContent = [
        `${proposal.from} → ${proposal.defaultBranch}`,
        `Current   ${proposal.base ?? 'empty'}`,
        `Revision  ${proposal.baseRevision ?? 'empty'}`,
        `Proposed  ${proposal.head}`,
        `Tree      ${proposal.treeHash}`,
        `Files     ${commit.files} (${commit.bytes} bytes)`,
        '',
        ...paths,
      ].join('\n');
      result.textContent = 'Click "Approve & merge with passkey" to verify the diff and sign in the independent approval window.';
      approve.disabled = false;
    });
    actions.append(details);

    const approve = button('Approve & merge with passkey', async () => {
      if (!review) throw Error('Review the changes first.');
      const currentReview = review;
      // Open synchronously inside the click handler so browsers allow the approval popup.
      const approved = openApproval({
        url: resolveApprovalUrl(windowUrlInput.value),
        object: what => repo.approvalObject(what, currentReview),
      });
      await repo.mergeMain(currentReview, { approved });
      await load();
      result.textContent = `Merge accepted for ${currentReview.head} into ${currentReview.defaultBranch}. Publication is separate.`;
    });
    from.onchange = () => {
      approve.disabled = true;
      details.textContent = '';
    };
    approve.disabled = true;
  }

  try {
    for (const topic of await createSourceRepo(session).repositories()) select.append(node('option', topic));
    select.onchange = () => {
      load().catch((e: unknown) => {
        result.textContent = errorMessage(e) ?? String(e);
      });
    };
    await load();
  } catch (e) {
    result.textContent = errorMessage(e) ?? String(e);
  }
}
