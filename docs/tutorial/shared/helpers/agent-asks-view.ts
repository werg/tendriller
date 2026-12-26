// An agent asks to publish and read a private area of a page: who asks, what it would read, and one
// button to allow it, one to decline. The same view serves Home (its notices and Access to connected
// pages, helpers/home-access.mjs) and a page's own Devices and access (helpers/devices-view.mjs).
// `list` and `answer` are the owner's `homePages.asks|answerAsk` or `groups.asks|answer`.
import { el, icon } from '../ui/design.ts';
import { accessFeedback } from './access-feedback.ts';

/** A request as the owner's methods list it (session/log-group-asks.mjs `GroupAsk`). */
export interface AgentAsk {
  group: string;
  label: string;
  member: string;
  accountId: string | null;
  name: string | null;
  publishes: boolean;
  reads: string[];
  closed: string[];
  declined: boolean;
  answerable: boolean;
  unchecked: boolean;
}

export interface AgentAskAnswer {
  allowed?: boolean;
  keyPending?: boolean;
  proposed?: unknown;
}

/** What a page's parts are called to its owner; other parts go by their own name. */
const PART_WORDS = new Map<string, string>([
  ['source', 'the page’s source code'],
  ['agent/message', 'the conversation on the page'],
]);
const partWord = (topic: string): string => PART_WORDS.get(topic) ?? topic.replaceAll(/[/_-]+/gu, ' ');
const listWords = (words: string[]): string => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`);

export interface AgentAskWordsOptions {
  title: string;
  agentName?: (accountId: string) => string | null | undefined;
}

/** Who asks for what, in plain sentences. */
export function agentAskWords(ask: AgentAsk, { title, agentName }: AgentAskWordsOptions) {
  const all = ask.accountId === null;
  const known = ask.accountId === null ? null : agentName?.(ask.accountId) ?? ask.name;
  const who = all ? 'All agents on this page' : known ? `@${known.replace(/^@/u, '')}` : 'An agent on this page';
  const act = ask.publishes ? 'publish and read' : 'read';
  const reads = [...(ask.publishes ? ['the published page'] : []), ...ask.reads.map(partWord)];
  return {
    who,
    headline: `${who} want${all ? '' : 's'} to ${act} “${title}”`,
    reads: `If you allow it, ${all ? 'they' : 'the agent'} can read ${listWords(reads)} in the private area “${ask.label}”. That includes everything already there, not only what is added later.`,
    closed: ask.closed.length ? `Still closed to ${all ? 'them' : 'it'}: ${listWords(ask.closed.map(label => `“${label}”`))}.` : '',
    allowed: `Allowed. ${who} can ${act} “${title}” now.`,
    keyPending: `Allowed. Open “${title}” once on a device where you already use it: that device passes the access on to ${all ? 'the agents' : 'the agent'}.`,
    declined: `Declined. ${who} still cannot ${act} “${title}”.`,
  };
}

/** Our own refusals already say what to do; anything else reads as access problems do elsewhere. */
function failureWords(error: unknown): string {
  const { code = '', message = '' } = (error ?? {}) as { code?: string; message?: string };
  return /^(?:GROUP_ASK|HOME_PAGE|HOME_ACCESS)/u.test(String(code)) && message ? message : accessFeedback(error);
}

export interface MountAgentAsksOptions {
  root: Element;
  title: string;
  list: () => Promise<AgentAsk[]>;
  answer: (ask: AgentAsk, allow: boolean) => Promise<AgentAskAnswer>;
  agentName?: (accountId: string) => string | null | undefined;
  showDeclined?: boolean;
  onAnswered?: () => void;
}

/**
 * The requests waiting on one page, in `root`. Hidden while there are none. Returns `{ refresh, close }`;
 * `refresh()` resolves to the requests read (null: they could not be read, which the view says).
 */
export function mountAgentAsks({ root, title, list, answer, agentName, showDeclined = true, onAnswered }: MountAgentAsksOptions) {
  const cards = el('div', { style: 'display:grid;gap:.6rem' });
  const outcome = el('p', { role: 'status', style: 'margin:0' });
  const section = el('section', { 'aria-label': `Requests from agents on ${title}`, dataset: { section: 'agent-asks' }, style: 'display:grid;gap:.6rem;overflow-wrap:anywhere' }, cards, outcome);
  section.hidden = true;
  root.append(section);
  let closed = false, busy = false;

  function card(ask: AgentAsk): HTMLElement {
    const words = agentAskWords(ask, { title, agentName });
    const feedback = el('p', { role: 'alert', style: 'margin:0' });
    const buttons: HTMLButtonElement[] = [];
    const decide = async (allow: boolean): Promise<void> => {
      busy = true;
      for (const button of buttons) button.disabled = true;
      feedback.textContent = allow ? 'Allowing…' : 'Declining…';
      try {
        const result = await answer(ask, allow);
        outcome.textContent = result?.proposed ? 'Proposed. It takes effect once enough approvers agree.' : !allow ? words.declined : result?.keyPending ? words.keyPending : words.allowed;
      } catch (error) {
        feedback.textContent = `${allow ? 'Could not allow this' : 'Could not decline this'}: ${failureWords(error)}`;
        for (const button of buttons) button.disabled = false;
        return;
      } finally { busy = false; }
      await refresh();
      onAnswered?.();
    };
    if (ask.answerable && ask.unchecked) buttons.push(el('button.ds-btn.secondary.sm', { type: 'button', dataset: { action: 'recheck-agent' }, onclick: () => void refresh() }, 'Check again'));
    if (ask.answerable && !ask.unchecked) buttons.push(el('button.ds-btn.sm', { type: 'button', dataset: { action: 'allow-agent' }, onclick: () => void decide(true) }, icon('check'), 'Allow'));
    if (ask.answerable && !ask.declined) buttons.push(el('button.ds-btn.secondary.sm', { type: 'button', dataset: { action: 'decline-agent' }, onclick: () => void decide(false) }, 'Decline'));
    return el('div.ds-card', { dataset: { ask: ask.member, label: ask.label }, style: 'display:grid;gap:.45rem' },
      el('strong', words.headline),
      ask.declined ? el('p.ds-muted', { style: 'margin:0' }, 'You declined this before. You can still allow it.') : null,
      el('p', { style: 'margin:0' }, words.reads),
      words.closed ? el('p.ds-muted', { style: 'margin:0' }, words.closed) : null,
      ask.answerable ? null : el('p.ds-muted', { style: 'margin:0' }, 'Only the page’s owner can answer this.'),
      ask.answerable && ask.unchecked ? el('p', { style: 'margin:0' }, 'The page’s own rules on who may read this could not be found or read, so it cannot be allowed here.') : null,
      buttons.length ? el('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap' }, ...buttons) : null,
      feedback);
  }

  async function refresh(): Promise<AgentAsk[] | null> {
    let asks: AgentAsk[];
    try { asks = await list(); } catch (error) {
      if (closed) return null;
      section.hidden = false;
      cards.replaceChildren(el('p', { role: 'alert', style: 'margin:0' }, `Could not check “${title}” for requests from agents: ${failureWords(error)}`),
        el('div', el('button.ds-btn.secondary.sm', { type: 'button', dataset: { action: 'recheck-agent' }, onclick: () => void refresh() }, 'Check again')));
      return null;
    }
    if (closed || busy) return asks;
    const shown = asks.filter(ask => showDeclined || !ask.declined);
    cards.replaceChildren(...shown.map(card));
    section.hidden = !shown.length && !outcome.textContent;
    return asks;
  }
  return { refresh, close(): void { closed = true; section.remove(); } };
}
