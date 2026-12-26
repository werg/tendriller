// Two questions the Desktop asks about its visitor, which must never stand in for each other:
// - hasAccount: signed in to an account (the page's `name.state` says `signedIn`). Only an account
//   claims a VM of its own, makes a separate page, mints agent invites or uses the cloud agent, and
//   a visitor without one is offered Sign in.
// - mayAuthor: may write to the Shared VM: a member (the session's `canAuthor`), a signed-in guest,
//   or anyone at all when the page lets anonymous visitors write. In a Shared VM open to anonymous
//   collaborators every visitor may author, account or not.
//
//   hasAccount(names)                              names: a `name.state` answer, or null
//   mayAuthor({ member, names, anonymousWrite })
//   showSignIn(status, { url, writer })            the status bar's Sign in link, kept while unchanged

/** A `name.state` answer. */
export type NameState = { signedIn?: boolean; mode?: string } | null | undefined;

export const hasAccount = (names: NameState): boolean => Boolean(names?.signedIn);

export const mayAuthor = ({ member = false, names = null, anonymousWrite = false }: {
  member?: boolean;
  names?: NameState;
  anonymousWrite?: boolean;
} = {}): boolean =>
  Boolean(member || (hasAccount(names) && names?.mode === 'guest') || anonymousWrite);

/**
 * The status bar (`status`, a live region) offers a visitor without an account its Sign in link
 * (`url`), "to collaborate" when it cannot write yet (`writer` false), else stays empty. The link is
 * built once and kept while nothing changes, so a re-render neither steals its focus nor makes a
 * screen reader say it again.
 */
export function showSignIn(status: HTMLElement, { url = null, writer = false }: { url?: string | null; writer?: boolean } = {}): void {
  if (!url) { if (status.firstChild) status.replaceChildren(); return; }
  const tail = writer ? '' : ' to collaborate';
  const link = status.firstElementChild as HTMLElement | null;
  if (link?.dataset.signIn !== undefined && link.getAttribute('href') === url && status.textContent === 'Sign in' + tail) return;
  const a = status.ownerDocument.createElement('a');
  a.dataset.signIn = '';
  a.href = url;
  a.textContent = 'Sign in';
  if (tail) status.replaceChildren(a, tail); else status.replaceChildren(a);
}
