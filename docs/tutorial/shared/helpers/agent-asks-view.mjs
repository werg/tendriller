// An agent asks to publish and read a private area of a page: who asks, what it would read, and one
// button to allow it, one to decline. The same view serves Home (its notices and Access to connected
// pages, helpers/home-access.mjs) and a page's own Devices and access (helpers/devices-view.mjs).
// `list` and `answer` are the owner's `homePages.asks|answerAsk` or `groups.asks|answer`.
import { el, icon } from '../ui/design.mjs';
import { accessFeedback } from './access-feedback.mjs';

/**
 * A request as the owner's methods list it (session/log-group-asks.mjs `GroupAsk`).
 * @typedef {object} AgentAsk
 * @property {string} group
 * @property {string} label
 * @property {string} member
 * @property {string | null} accountId
 * @property {string | null} name
 * @property {boolean} publishes
 * @property {string[]} reads
 * @property {string[]} closed
 * @property {boolean} declined
 * @property {boolean} answerable
 * @property {boolean} unchecked
 */
/** @typedef {{ allowed?: boolean, keyPending?: boolean, proposed?: unknown }} AgentAskAnswer */

/** What a page's parts are called to its owner; other parts go by their own name. */
const PART_WORDS = new Map([['source', 'the page’s source code'], ['agent/message', 'the conversation on the page']]);
const partWord = (/** @type {string} */ topic) => PART_WORDS.get(topic) ?? topic.replaceAll(/[/_-]+/gu, ' ');
const listWords = (/** @type {string[]} */ words) => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`);

/**
 * Who asks for what, in plain sentences.
 * @param {AgentAsk} ask
 * @param {{ title: string, agentName?: (accountId: string) => string | null | undefined }} options
 */
export function agentAskWords(ask, { title, agentName }) {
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
function failureWords(/** @type {unknown} */ error) {
  const { code = '', message = '' } = /** @type {{ code?: string, message?: string }} */ (error ?? {});
  return /^(?:GROUP_ASK|HOME_PAGE|HOME_ACCESS)/u.test(String(code)) && message ? message : accessFeedback(error);
}

/**
 * The requests waiting on one page, in `root`. Hidden while there are none. Returns `{ refresh, close }`;
 * `refresh()` resolves to the requests read (null: they could not be read, which the view says).
 * @param {{
 *   root: Element, title: string,
 *   list: () => Promise<AgentAsk[]>,
 *   answer: (ask: AgentAsk, allow: boolean) => Promise<AgentAskAnswer>,
 *   agentName?: (accountId: string) => string | null | undefined,
 *   showDeclined?: boolean, onAnswered?: () => void,
 * }} options
 */
export function mountAgentAsks({ root, title, list, answer, agentName, showDeclined = true, onAnswered }) {
  const cards = el('div', { style: 'display:grid;gap:.6rem' });
  const outcome = el('p', { role: 'status', style: 'margin:0' });
  const section = el('section', { 'aria-label': `Requests from agents on ${title}`, dataset: { section: 'agent-asks' }, style: 'display:grid;gap:.6rem;overflow-wrap:anywhere' }, cards, outcome);
  section.hidden = true;
  root.append(section);
  let closed = false, busy = false;

  function card(/** @type {AgentAsk} */ ask) {
    const words = agentAskWords(ask, { title, agentName });
    const feedback = el('p', { role: 'alert', style: 'margin:0' });
    const decide = async (/** @type {boolean} */ allow) => {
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
    /** @type {HTMLButtonElement[]} */
    const buttons = [];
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

  /** @returns {Promise<AgentAsk[] | null>} */
  async function refresh() {
    /** @type {AgentAsk[]} */
    let asks;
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
  return { refresh, close() { closed = true; section.remove(); } };
}
