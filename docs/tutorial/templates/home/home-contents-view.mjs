// "Save this Home's contents" and "Add from a file" (./home-contents.mjs), under Home's Account tab.
import { confirmInPlace, el } from '@tendriller/kit/ui/design';
import { countContents, planTakeIn, readHome, readHomeFile, takeIn, writeHomeFile } from './home-contents.mjs';

/** @typedef {import('./home-contents.mjs').LeftOut} LeftOut */
/** @typedef {import('./home-contents.mjs').HomeStore} HomeStore */
/** @typedef {Awaited<ReturnType<typeof import('./home-session.mjs').openHome>>['session']} HomeSession */
/** @typedef {{ publicKey: string, self: boolean, subject: string, label: string, accountId: string | null, role: string | null }} Member */
/** What the account knows of Home's surroundings. @typedef {{ organization: boolean, pages: readonly { title: string, origin: string }[], agents: readonly { name: string, pages: readonly string[] }[] }} Around */

const count = (/** @type {number} */ n, /** @type {string} */ one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const numbers = (/** @type {{ links: number, folders: number }} */ c) => `${count(c.folders, 'folder')} and ${count(c.links, 'link')}`;
const messageOf = (/** @type {unknown} */ error) => /** @type {{ message?: string } | null} */ (error)?.message || 'Something went wrong.';

/** The part of a Home session taking in uses. @param {HomeSession} session @returns {HomeStore} */
export const homeStore = session => ({
  links: async input => /** @type {import('./home-contents.mjs').LinksPage} */ (/** @type {{ value?: unknown }} */ (await session.query('links', input)).value),
  upsert: (input, options) => /** @type {ReturnType<HomeStore['upsert']>} */ (/** @type {unknown} */ (session.command('upsertLink', input, options))),
});

/**
 * What the file cannot carry, by name and in the order a new Home needs it. Read from this device
 * and the account; what cannot be read just now is said so.
 * @param {(name: string, args?: unknown[]) => Promise<unknown>} call Home's owner methods
 * @param {Around} around @returns {Promise<LeftOut[]>}
 */
export async function leftOut(call, { organization, pages, agents }) {
  const ask = async (/** @type {string} */ name, /** @type {unknown[]} */ ...args) => /** @type {any} */ (await call(name, args).catch(() => null));
  const [state, methods, central, contacts] = await Promise.all([
    ask('admission.state'), ask('homeRecovery.methods'), ask('homeCentral.status'), ask('homeGuardians.status', { guarding: false }),
  ]);
  const members = /** @type {Member[]} */ (state?.members ?? []);
  const own = members.find(m => m.self)?.accountId ?? null;
  const nameOf = (/** @type {Member} */ m) => `${m.label} (${m.publicKey.slice(0, 4)})`;
  const person = (/** @type {{ label?: string, email?: string }} */ c) => [c.label, c.email].filter(Boolean).join(', ') || 'A contact without a name';
  /** @type {LeftOut[]} */
  const list = [
    { what: 'Recovery', now: [state?.homeRecoveryEnabled && 'Recovery code', methods?.hosted && 'Copy kept with your account', methods?.passkey && 'Passkey', central?.centralOnLog && 'Automatic unlock on new devices'].filter(Boolean),
      again: 'Set up recovery first: a code, a passkey or the copy kept with your account. The code for this Home does not open another one.' },
    ...(organization ? [] : [
      { what: 'Trusted contacts', now: (contacts?.contacts ?? []).map(person), again: 'Invite them again. Each has to accept again.' },
      { what: 'People you are a trusted contact for', now: (contacts?.guarding ?? []).map((/** @type {{ owner?: string }} */ g) => g.owner || 'Somebody'), again: 'Ask them to invite you again.' },
    ]),
    { what: 'Your devices', now: members.filter(m => m.subject === 'device' && (m.self || (own !== null && m.accountId === own))).map(m => (m.self ? 'This device' : nameOf(m))),
      again: 'Open Home on each of them while signed in.' },
    { what: 'Access to your pages', now: pages.map(p => `${p.title} (${p.origin})`), again: 'Open each page once and connect it to Home. Until then Home lists it but does not manage it.' },
    ...(organization ? [{ what: 'Other people’s roles', now: members.filter(m => m.subject === 'device' && m.accountId !== null && m.accountId !== own).map(m => `${nameOf(m)}: ${m.role ?? 'member'}`), again: 'Members of the organization get in by signing in. Give the roles again that differ.' }] : []),
    { what: 'Agents', now: [
      ...members.filter(m => m.subject === 'agent').map(m => `${m.label}: ${m.role ?? 'member'} of this Home`),
      ...agents.filter(a => a.pages.length).map(a => `${a.name}: ${a.pages.join(', ')}`),
    ], again: 'Give each agent its pages again.' },
  ];
  return list.filter(entry => entry.now.length);
}

/** @param {readonly LeftOut[]} list @param {string} intro */
const leftOutList = (list, intro) => (list.length ? el('details.home-contents-left', el('summary', intro),
  el('ol', list.map(entry => el('li', el('strong', entry.what), el('span', ` ${entry.again}`), el('ul', entry.now.map(name => el('li', name))))))) : null);
const nameList = (/** @type {string} */ summary, /** @type {readonly { title: string }[]} */ links) => (links.length ? el('details.home-contents-left', el('summary', summary), el('ul', links.map(link => el('li', link.title)))) : null);

const accessNote = (/** @type {readonly { title: string }[]} */ links, /** @type {string} */ then) => nameList(`In ${count(links.length, 'link')} an invitation or key was left out of the address. ${then}`, links);

/**
 * @param {{ session: HomeSession, around: () => Around, onChanged?: () => unknown }} options
 * @returns {HTMLElement}
 */
export function mountHomeContents({ session, around, onChanged = () => {} }) {
  const home = homeStore(session), stop = new AbortController();
  const status = el('div.home-contents-status', { role: 'status', 'aria-live': 'polite' });
  const say = (/** @type {(Node | string | null)[]} */ ...nodes) => status.replaceChildren(...nodes.filter(node => node !== null));
  const failed = (/** @type {unknown} */ error) => say(el('p.home-contents-error', messageOf(error)));
  const saveBtn = el('button.ds-btn.secondary.sm', { type: 'button', dataset: { action: 'save-home-contents' } }, 'Save this Home’s contents');
  const addBtn = el('button.ds-btn.secondary.sm', { type: 'button', dataset: { action: 'add-home-contents' } }, 'Add from a file');
  const input = el('input', { type: 'file', accept: '.json,application/json', hidden: true, 'aria-label': 'A saved Home file' });
  const busy = async (/** @type {() => Promise<void>} */ work) => {
    saveBtn.disabled = addBtn.disabled = true;
    try { await work(); } catch (error) { failed(error); } finally { saveBtn.disabled = addBtn.disabled = false; }
  };

  saveBtn.onclick = () => busy(async () => {
    say(el('p.ds-muted', 'Reading this Home…'));
    const [{ links }, notIncluded] = await Promise.all([readHome(home), leftOut((name, args = []) => session.extensions.call(name, args), around())]);
    const source = writeHomeFile({ links, notIncluded });
    const inFile = readHomeFile(source);
    const url = URL.createObjectURL(new Blob([source], { type: 'application/json' }));
    el('a', { href: url, download: `home-contents-${new Date().toISOString().slice(0, 10)}.json` }).click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    say(
      el('p', el('strong', `Saved: ${numbers(countContents(inFile.links))}.`), ' Every link with its folder, notes and pin. Keep the file private: whoever has it can read them and open pages by their private address.'),
      inFile.unreadable ? el('p.home-contents-error', `${count(inFile.unreadable, 'entry', 'entries')} could not be written in a form that can be added again.`) : null,
      accessNote(inFile.links.filter(link => link.accessLeftOut), 'The page itself is in the file.'),
      leftOutList(notIncluded, 'Not in the file: what you set up again in a new Home'),
    );
  });

  const run = async (/** @type {import('./home-contents.mjs').HomeFile} */ file) => {
    const progress = el('p.ds-muted', 'Adding…');
    say(progress);
    const result = await takeIn(home, file, { signal: stop.signal, onProgress: (done, of) => { progress.textContent = of ? `Adding ${done.toLocaleString()} of ${of.toLocaleString()}…` : 'Checking…'; } });
    onChanged();
    const facts = [
      result.added ? `${count(result.added, 'link')} added` : null, result.updated ? `${result.updated} brought up to date` : null, result.same ? `${result.same} already here` : null,
    ].filter(Boolean);
    const goOn = result.missing ? el('button.ds-btn.sm', { type: 'button', onclick: () => busy(() => run(file)) }, `Go on with the other ${result.missing.toLocaleString()}`) : null;
    say(
      result.holds ? el('p', el('strong', `This Home now has ${numbers(result.holds)}.`), facts.length ? ` ${facts.join(', ')}.` : '') : null,
      result.stopped ? el('p.home-contents-error', `Stopped before the end: ${result.stopped.message} ${count(result.missing, 'link')} of the file ${result.missing === 1 ? 'is' : 'are'} not in this Home yet.`) : null,
      goOn,
      accessNote(result.withoutAccess, 'Ask for access again where a page does not open.'),
      nameList(`${count(result.newer.length, 'link')} changed here since the file was saved: kept as ${result.newer.length === 1 ? 'it is' : 'they are'} here`, result.newer),
      nameList(`${count(result.noRoom.length, 'link')} did not fit: a Home holds at most 2,000. Remove some, then add the file again`, result.noRoom),
      result.unreadable ? el('p.home-contents-error', `${count(result.unreadable, 'entry', 'entries')} of the file could not be used and ${result.unreadable === 1 ? 'was' : 'were'} left out.`) : null,
      leftOutList(file.notIncluded, 'Set up again here, in this order'),
    );
  };
  addBtn.onclick = () => input.click();
  input.onchange = () => busy(async () => {
    const chosen = input.files?.[0];
    input.value = '';
    if (!chosen) return;
    say(el('p.ds-muted', 'Reading the file…'));
    const file = readHomeFile(await chosen.text());
    const plan = planTakeIn(file, await readHome(home)), changes = plan.add.length + plan.update.length;
    say(el('p', el('strong', `In the file: ${numbers(countContents(file.links))}.`), file.savedAt ? ` Saved on ${new Date(file.savedAt).toLocaleDateString()}.` : ''));
    if (changes && !(await confirmInPlace(addBtn, { message: `Add ${count(plan.add.length, 'link')}${plan.update.length ? ` and bring ${plan.update.length} up to date` : ''}?`, confirmLabel: 'Add', cancelLabel: 'Cancel', tone: 'neutral' }))) { say('Nothing was added.'); return; }
    await run(file);
  });
  session.signal?.addEventListener('abort', () => stop.abort(), { once: true });

  return el('div.home-contents', { dataset: { homeContents: '' } },
    el('p.ds-muted', { style: 'margin:0' }, 'Your links with their folders, notes and pins, as a private file. It is made and read on this device and holds none of your keys.'),
    el('div.home-contents-actions', saveBtn, addBtn, input), status);
}
