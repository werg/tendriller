import { brandImgSrc } from "../brand";
import { servicePage } from './ui';

export const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);

export function authorizationPage(title: string, body: string, callbackOrigin?: string): Response {
  const response = servicePage(title, body);
  // Browsers also apply form-action to the redirect after the same-origin POST.
  const formTargets = callbackOrigin ? `'self' ${callbackOrigin}` : "'self'";
  response.headers.set('Content-Security-Policy', `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self'${brandImgSrc()}; form-action ${formTargets}; base-uri 'none'; frame-ancestors 'none'`);
  response.headers.set('Referrer-Policy', 'no-referrer');
  response.headers.set('X-Content-Type-Options', 'nosniff');
  return response;
}

/**
 * Which pages an assistant may use (assistant-access.ts), as a choice with what each means. Nothing
 * is chosen for them the first time. `hostKeys` false: they let the host keep no key, so "all" is no option.
 * `publishes`: one that changes pages may publish them too.
 */
export function pageAccessChoice(name: string, chosen: 'all' | 'picked' | null, { hostKeys, writes, publishes }: { readonly hostKeys: boolean; readonly writes: boolean; readonly publishes: boolean }): string {
  const option = (value: 'all' | 'picked', title: string, text: string, off = false) => `<label class="list-item" style="cursor:${off ? 'default' : 'pointer'};align-items:flex-start;justify-content:flex-start;gap:.7rem"><input type="radio" name="access" value="${value}" required${chosen === value ? ' checked' : ''}${off ? ' disabled' : ''} style="width:auto;margin-top:.25rem;flex:none"><span class="list-item-main"><strong class="list-item-title">${title}</strong><span class="list-item-sub" style="display:block">${text}</span></span></label>`;
  const who = escapeHtml(name);
  return `<fieldset style="border:0;padding:0;margin:1rem 0"><legend style="font-weight:600;margin-bottom:.5rem">Which of your pages may ${who} use?</legend><div class="list">
    ${option('picked', 'Only pages I pick', `You connect ${who} to a page on that page, under Page options, Agents &amp; MCP.`)}
    ${option('all', 'All my pages', hostKeys ? `${who} can ${writes ? publishes ? 'read, change and publish' : 'read and change' : 'read'} every page of yours, including ones you make later. You can take it off any page.`
      : 'Not available while you use “Only I hold the key”, because Tendriller holds a page’s key while it serves an assistant.', !hostKeys)}
    </div><p class="muted" style="font-size:.88rem;margin-top:.6rem">Pages that an assistant makes for you are open to all the assistants you connect. Your Home, your teams’ pages and pages in Paranoid mode stay out of “All my pages”.</p></fieldset>`;
}

export function decisionForm(token: string, button: string, choice = ''): string {
  return `<form method="post"><input type="hidden" name="intent" value="${escapeHtml(token)}">${choice}<div class="actions"><button type="submit" name="decision" value="allow">${escapeHtml(button)}</button><button class="secondary" type="submit" name="decision" value="deny" formnovalidate>Cancel</button></div></form>`;
}
