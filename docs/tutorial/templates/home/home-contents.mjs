// Home's contents as a file: what the person put into Home (its links, with their folders, notes and
// pins), made and read in this tab. The file never goes through the service, and holds no keys: what
// it cannot carry (recovery, devices, access to pages, agents) it names, for reading only.
//
// Taking a file in goes through `upsertLink`, one entry each under its own id, and compares with what
// Home holds first. So the same file changes nothing the second time, and after an interruption the
// same file goes on where it stopped.

export const FORMAT = 'tendriller-home-contents/v1';
const PRIVATE = 'Private: this file lists the pages you keep in Home, with your own notes. Some pages have a private address (it contains /s/), and whoever has this file can open those pages with it. It holds none of your keys, no recovery codes and no sign-in.';
/** Entries sent before their results are read. */
const BATCH = 50;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_ENTRIES = 10_000;
const DAY = 24 * 60 * 60 * 1000;

/** A link as the file holds it. @typedef {{ id: string, slug: string, title: string, url: string, folder: string, notes: string, pinned: boolean, updatedAt: number, accessLeftOut?: true }} FileLink `accessLeftOut`: its address carried an invitation or key, which the file does not. */
/** A link as Home's `links` query answers it (./domain.mjs). @typedef {{ id: string, slug: string, title: string, url: string, folder: string, notes: string, pinned: number | boolean, updated_at: number }} HomeLink */
/** What the file cannot carry: its name, what is there now, and how the person gets it back. @typedef {{ what: string, now: string[], again: string }} LeftOut */
/** @typedef {{ savedAt: string, links: FileLink[], unreadable: number, notIncluded: LeftOut[] }} HomeFile */
/** @typedef {{ links: HomeLink[], total: number, limit: number }} LinksPage */
/**
 * What taking in needs of a Home: its links, and one write.
 * @typedef {{ links(input: { after?: string }): Promise<LinksPage>,
 *   upsert(input: { id: string, slug: string, title: string, url: string, origin: string, folder: string, notes: string, pinned: boolean }, options: { operationId: string }): Promise<{ materialized(): Promise<{ outcome: string, rejectionCode?: string } | null> }> }} HomeStore
 */

const refused = (/** @type {string} */ code, /** @type {string} */ message) => Object.assign(Error(message), { code });

/** The origin `upsertLink` accepts for `url`, or null: https, or http on this machine; no sign-in in the address. @param {string} url */
export function originOfLink(url) {
  if (url.length > 2048 || /[\s\u0000-\u001f\u007f]/u.test(url)) return null;
  const origin = url.split('/').slice(0, 3).join('/');
  return /^(?:https:\/\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?|http:\/\/(?:localhost|127\.0\.0\.1):\d{1,5})$/iu.test(origin) ? origin : null;
}

// A parameter that opens something says so in the last word of its name (`access_token`, `inviteKey`;
// not `keyword`, `postcode`, `token_type`). Some of those words name ordinary things as well
// (`country_code=DE`, `sort-key=title`): they count beside one of the others, or with a value only a key has.
const OPENS = new Set(['invite', 'invitation', 'token', 'secret', 'password', 'passwd', 'pwd', 'apikey', 'credential', 'credentials']);
const MAY_OPEN = new Set(['key', 'code', 'auth', 'signature', 'sig', 'connection', 'unlock', 'resume']);
/** A run of letters and digits as keys have, words do not. @param {string} value */
const keyLike = value => (value.match(/[A-Za-z\d]{12,}/gu) ?? []).some(run => /\d/u.test(run) || (/[a-z]/u.test(run) && /[A-Z]/u.test(run)));
/** @param {string} part One `name=value` of an address. */
function opens(part) {
  const at = part.indexOf('=');
  if (at < 1 || at === part.length - 1) return false;
  const words = part.slice(0, at).replace(/([a-z\d])([A-Z])/gu, '$1 $2').toLowerCase().split(/[^a-z\d]+/u), last = words[words.length - 1];
  return OPENS.has(last) || (MAY_OPEN.has(last) && (words.some(word => OPENS.has(word)) || keyLike(part.slice(at + 1))));
}

/**
 * `url` without an invitation or key it carries: whoever holds such a link gets in, so it stays out
 * of the file. Any other address is returned as it is, byte for byte: also a page's private address
 * (`/s/<key>/`), without which a guest of that page does not find back to it.
 * @param {string} url
 */
export function withoutAccess(url) {
  const hashAt = url.indexOf('#');
  const fragment = hashAt < 0 ? '' : url.slice(hashAt + 1);
  let address = hashAt < 0 ? url : url.slice(0, hashAt);
  const queryAt = address.indexOf('?');
  if (queryAt >= 0) {
    const parts = address.slice(queryAt + 1).split('&'), kept = parts.filter(part => !opens(part));
    if (kept.length < parts.length) address = `${address.slice(0, queryAt)}${kept.length ? `?${kept.join('&')}` : ''}`;
  }
  // An invitation or handoff in the fragment is there alone, or beside what only it needs
  return hashAt < 0 || fragment.split(/[?&]/u).some(opens) ? address : `${address}#${fragment}`;
}

/** @param {HomeLink} link @returns {FileLink} */
const fileLink = link => {
  const url = withoutAccess(link.url);
  return { id: link.id, slug: link.slug, title: link.title, url, folder: link.folder || 'General', notes: link.notes,
    pinned: Boolean(link.pinned), updatedAt: Number(link.updated_at), ...(url === link.url ? {} : { accessLeftOut: /** @type {const} */ (true) }) };
};
const content = (/** @type {FileLink} */ rest) => JSON.stringify([rest.slug, rest.title, rest.url, rest.folder, rest.notes, rest.pinned]);

/** How many links and folders. @param {readonly { folder: string }[]} links */
export const countContents = links => ({ links: links.length, folders: new Set(links.map(link => link.folder || 'General')).size });

/** Every link of a Home, and how many it holds at most. @param {Pick<HomeStore, 'links'>} home */
export async function readHome(home) {
  /** @type {HomeLink[]} */
  const links = [];
  for (;;) {
    const page = await home.links(links.length ? { after: links[links.length - 1].id } : {});
    links.push(...page.links);
    if (links.length >= page.total || page.links.length === 0) return { links, limit: page.limit };
  }
}

/** The file's text. @param {{ links: readonly HomeLink[], notIncluded?: readonly LeftOut[], now?: number }} home */
export function writeHomeFile({ links, notIncluded = [], now = Date.now() }) {
  const kept = links.map(fileLink);
  return `${JSON.stringify({ format: FORMAT, private: PRIVATE, savedAt: new Date(now).toISOString(), contents: countContents(kept), links: kept, notIncluded }, null, 2)}\n`;
}

/** @param {unknown} value @param {number} max */
const text = (value, max) => typeof value === 'string' && value.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value);

/** One entry of a file, every field checked, or null. @param {unknown} raw @param {number} now @returns {FileLink | null} */
function checkedLink(raw, now) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { id, slug = '', title, url, folder = 'General', notes = '', pinned = false, updatedAt, accessLeftOut } = /** @type {Record<string, unknown>} */ (raw);
  if (!text(id, 64) || !text(slug, 80) || !text(title, 200) || !text(folder, 64) || !text(notes, 2000) || typeof url !== 'string' || typeof pinned !== 'boolean') return null;
  const link = /** @type {FileLink} */ ({ id, slug, title, url, folder, notes, pinned, updatedAt });
  if (!link.id || link.id !== link.id.trim() || !link.title.trim() || !originOfLink(url)) return null;
  // A time ahead of now would win over every change made here
  if (!Number.isSafeInteger(updatedAt) || link.updatedAt < 0 || link.updatedAt > now + DAY) return null;
  return { ...link, title: link.title.trim(), folder: link.folder.trim() || 'General', ...(accessLeftOut === true ? { accessLeftOut } : {}) };
}

/**
 * A chosen file, checked. A file of another kind, or one that is not whole, is refused; single
 * entries that cannot be used are left out and counted.
 * @param {string} source @param {{ now?: number }} [options] @returns {HomeFile}
 */
export function readHomeFile(source, { now = Date.now() } = {}) {
  if (source.length > MAX_FILE_BYTES) throw refused('HOME_FILE_TOO_LARGE', 'This file is too large to be a saved Home.');
  let file;
  try { file = /** @type {unknown} */ (JSON.parse(source)); } catch { throw refused('HOME_FILE_DAMAGED', 'This file is damaged or incomplete. Nothing was added.'); }
  const { format, savedAt, contents, links, notIncluded } = /** @type {Record<string, unknown>} */ (file && typeof file === 'object' ? file : {});
  if (format !== FORMAT) throw refused('HOME_FILE_FORMAT', 'This is not a file saved with “Save this Home’s contents”. Nothing was added.');
  if (!Array.isArray(links) || links.length > MAX_ENTRIES || /** @type {{ links?: unknown } | null | undefined} */ (contents)?.links !== links.length) throw refused('HOME_FILE_DAMAGED', 'This file is damaged or incomplete. Nothing was added.');
  /** @type {Map<string, FileLink>} */
  const read = new Map();
  for (const raw of links) {
    const link = checkedLink(raw, now);
    if (link && !read.has(link.id)) read.set(link.id, link);
  }
  const names = (/** @type {unknown} */ list) => (Array.isArray(list) ? list.filter(name => text(name, 400)).slice(0, 2000) : []);
  return {
    savedAt: typeof savedAt === 'string' && Number.isFinite(Date.parse(savedAt)) ? savedAt : '',
    links: [...read.values()], unreadable: links.length - read.size,
    notIncluded: (Array.isArray(notIncluded) ? notIncluded.slice(0, 20) : []).filter(entry => entry && text(entry.what, 200) && text(entry.again, 1000))
      .map(entry => ({ what: entry.what, now: names(entry.now), again: entry.again })),
  };
}

/**
 * What taking `file` in changes in a Home holding `links`: entries to write, those already there,
 * those that are newer here and stay, and those Home has no room for (pinned and newest go first).
 * @param {HomeFile} file @param {{ links: readonly HomeLink[], limit: number }} home
 */
export function planTakeIn(file, { links, limit }) {
  const byId = new Map(links.map(link => [link.id, link])), byAddress = new Map(links.map(link => [withoutAccess(link.url), link]));
  /** @type {{ add: FileLink[], update: FileLink[], same: FileLink[], newer: FileLink[], noRoom: FileLink[] }} */
  const plan = { add: [], update: [], same: [], newer: [], noRoom: [] };
  for (const link of file.links) {
    // The page may be here under an entry of its own
    const here = byId.get(link.id) ?? byAddress.get(withoutAccess(link.url));
    if (!here) plan.add.push(link);
    else if (content({ ...link, url: withoutAccess(link.url) }) === content(fileLink(here))) plan.same.push(link);
    else if (here.id !== link.id || here.updated_at > link.updatedAt) plan.newer.push(link);
    // Its address here may still carry the access the file leaves out
    else plan.update.push(withoutAccess(here.url) === link.url ? { ...link, url: here.url } : link);
  }
  plan.add.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
  plan.noRoom = plan.add.splice(Math.max(0, limit - links.length));
  return plan;
}

/**
 * Take a file in. Returns what happened and what Home holds afterwards, read from Home. If it stops
 * half-way, `stopped` says why and the same call goes on with what is missing.
 * @param {HomeStore} home @param {HomeFile} file
 * @param {{ onProgress?: (done: number, of: number) => void, signal?: AbortSignal }} [options]
 */
export async function takeIn(home, file, { onProgress = () => {}, signal } = {}) {
  const plan = planTakeIn(file, await readHome(home));
  const work = [...plan.add, ...plan.update], run = crypto.randomUUID();
  let done = 0, stopped = /** @type {{ message: string } | null} */ (null);
  onProgress(0, work.length);
  try {
    while (done < work.length) {
      signal?.throwIfAborted();
      const sent = [];
      for (const { updatedAt: _at, accessLeftOut: _cut, ...link } of work.slice(done, done + BATCH)) {
        sent.push(await home.upsert({ ...link, origin: /** @type {string} */ (originOfLink(link.url)) }, { operationId: `home-file.${run}.${link.id}` }));
      }
      for (const operation of sent) {
        const verdict = await operation.materialized();
        if (verdict && verdict.outcome !== 'accepted') throw refused(verdict.rejectionCode ?? 'refused', `Home did not take “${work[done].title}” (${verdict.rejectionCode ?? 'refused'}).`);
        onProgress(++done, work.length);
      }
    }
  } catch (error) { stopped = { message: /** @type {Error} */ (error)?.message || 'It was interrupted.' }; }
  // Counted from Home, whatever the file says
  const after = await readHome(home).catch(() => null);
  const left = after ? planTakeIn(file, after) : null;
  return {
    stopped, holds: after ? countContents(after.links) : null,
    added: plan.add.length - (left?.add.length ?? plan.add.length), updated: plan.update.length - (left?.update.length ?? plan.update.length),
    missing: left ? left.add.length + left.update.length : work.length,
    // Added without the access their address had: such a page asks for it again
    withoutAccess: plan.add.filter(link => link.accessLeftOut),
    same: plan.same.length, newer: plan.newer, noRoom: plan.noRoom, unreadable: file.unreadable,
  };
}
