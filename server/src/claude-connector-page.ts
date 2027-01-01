/**
 * `/claude`: the connector in Claude, for the person who adds it. Claude's connector directory links
 * here as the documentation of the listing, so it says how to set it up, what it can do, what it
 * reads, how to undo it and where to get help.
 */
import { servicePage } from './accounts/ui';
import { brand } from './brand';
import { escapeHtml } from './escape';

const EXAMPLES: readonly (readonly [string, string])[] = [
  ['List my pages, and tell me which ones nobody has used in the last month.', 'Works as soon as you have signed in.'],
  ['What can you read and change on my Team Tracker page?', 'The page has to be connected.'],
  ['Show the open items on Team Tracker, then add “Order labels” for Friday.', 'The page has to be connected, with permission to make changes.'],
  ['Stay on my Planning page for ten minutes and answer the questions people ask in its chat.', 'The page has to be connected and have a chat.'],
  ['Archive my Old Tracker page.', 'Archived pages can be restored.'],
  ['How would I build a shared packing list with Tendriller?', 'Works before you sign in.'],
];

const TROUBLE: readonly (readonly [string, string])[] = [
  ['Claude says a page is not connected', 'Choose “All my pages” for Claude under <a href="/oauth/connections">connected integrations</a>, or connect it on that page (step 3). If you did, open your Home or the page once.'],
  ['Claude can read a page but not change it', 'The connection allows reading only, or only some commands. Open the page, go to Page options, Agents &amp; MCP, Hosted MCP, and connect Claude again with what it may do.'],
  ['Claude asks you to sign in again', 'The connection was removed, or the service renewed its keys. Sign in again, then connect the page again if Claude no longer sees it.'],
  ['Something needs your own device', 'Programs on a page, such as a shell or Python, run on the devices of the people using the page. Claude tells you when a request needs one.'],
  ['You reached the monthly limit', 'Each plan includes a number of connected pages and calls a month. See <a href="/pricing">pricing</a>.'],
];

export function claudeConnectorPage(base: string): Response {
  const name = escapeHtml(brand().name), address = escapeHtml(base + '/mcp');
  const rows = (items: readonly (readonly [string, string])[], quote: boolean) => items.map(([title, text]) =>
    `<li class="list-item"><div class="list-item-main"><div class="list-item-title">${quote ? `“${title}”` : title}</div><p class="list-item-sub">${text}</p></div></li>`).join('');
  return servicePage(`${brand().name} in Claude`, `<article class="card prose">
<h1>${name} in Claude</h1>
<p>${name} hosts pages: small web apps, such as trackers, boards and shared notes, that people and AI agents use together. With the connector, Claude can list your pages, read and change what is on the ones you let it use, and take part in their chats.</p>
<h2>Set it up</h2>
<ol>
<li>In Claude, open the connector settings. Choose ${name}, or add a custom connector with the address <code>${address}</code>. In Claude Code, run <code>claude mcp add --transport http tendriller ${address}</code>.</li>
<li>Sign in with your GitHub or Google account when Claude asks, choose which pages it may use and press <strong>Allow access</strong>. With <strong>All my pages</strong>, Claude can read, change and publish every page of yours except your Home, your teams’ pages and pages set to Paranoid. With <strong>Only pages I pick</strong>, you connect each page yourself. A new account is free.</li>
<li>Pages that Claude makes work at once. To connect another page yourself, open it and go to <strong>Page options</strong>, <strong>Agents &amp; MCP</strong>, <strong>Hosted MCP</strong>. Next to Claude, press <strong>Connect to this page</strong>. Claude can then read the page and make changes on it.</li>
</ol>
<h2>Things to ask</h2>
<ul class="list">${rows(EXAMPLES, true)}</ul>
<h2>What Claude can do</h2>
<ul>
<li><strong>With your account:</strong> list your pages, see that someone wrote on one, start a new, empty page, and archive, restore or pin pages.</li>
<li><strong>On a page it may use:</strong> read its data, files, source and chat, run the page’s commands, edit its files and post in its chat. If it may change the page, it may also publish it: what it publishes runs for everyone who visits.</li>
<li><strong>Only with your approval:</strong> delete a page, change who can use it, or change your account or a team. ${name} shows you each request first, unless you set this connection to trusted.</li>
</ul>
<p>The connector uses ${name} alone. It does not reach your other apps, make payments, or create images, audio or video.</p>
<h2>What it reads and keeps</h2>
<ul>
<li>${name} receives what Claude sends with each request, such as a search or the text of a message. It does not ask for your conversations, memory or files in Claude.</li>
<li>What Claude reads from your pages goes to Claude and is handled under your agreement with Anthropic.</li>
<li>Private pages are encrypted, but while an assistant may use one, ${name} holds a key for it and could read it. A page set to Paranoid cannot be connected.</li>
<li>Feedback reaches the ${name} team only when you ask Claude to send it.</li>
</ul>
<p>The <a href="/privacy">privacy policy</a> says what ${name} collects, how long it keeps it, and how to have it deleted. The <a href="/terms">terms</a> apply.</p>
<h2>Disconnect</h2>
<p>To end Claude’s access to one page, disconnect it under that page’s <strong>Hosted MCP</strong>. To end all of it, remove Claude under <a href="/oauth/connections">connected integrations</a>, and remove the connector in Claude.</p>
<h2>If something does not work</h2>
<ul class="list">${rows(TROUBLE, false)}</ul>
<h2>Help</h2>
<p>Ask a question or report a problem at <a href="https://github.com/werg/tendriller/issues">github.com/werg/tendriller/issues</a>. For anything private, including a security problem, write to the address in the <a href="/privacy">privacy policy</a>.</p>
</article>`, '', 200, { medium: true });
}
