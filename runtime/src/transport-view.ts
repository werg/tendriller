import type { RuntimeTransport, TransportDiagnosticConnection, TransportDiagnosticReport } from '../../contract/transport-diagnostics.d.mts';

const VIA: Record<TransportDiagnosticConnection['via'][number], string> = {
  neighbour: 'a neighbour on this page', group: 'shares an open window', requested: 'in your call', accepted: 'asked to connect',
};
const route = (link: TransportDiagnosticConnection) => `Direct connection${link.via.length ? ` · ${link.via.map(via => VIA[via]).join(', ')}` : ''}`;

/** Who a link reaches, from the report's bounded peer description; numbered when anonymous. */
export function peerName(link: TransportDiagnosticConnection, counters: { member: number; device: number }): string {
  const { peer } = link;
  if (peer.role === 'agent') return peer.handle ? `@${peer.handle}` : 'Agent';
  if (peer.role === 'own-device') return peer.label ? `Your other device (${peer.label})` : 'Your other device';
  if (peer.role === 'member') return peer.email ?? `Member ${++counters.member}`;
  return `Device ${++counters.device}`;
}

/** Plain-language summary of the bounded local report; never peer keys or addresses. */
export function connectionSummary(report: TransportDiagnosticReport): string {
  const count = report.authenticatedPeers;
  let text = report.state === 'closed' ? 'Connection details are paused.'
    : report.state === 'unavailable' ? 'This page makes no direct connections. Your changes sync through the page\'s service.'
    : count === null ? 'Checking for direct connections…'
    : count > 0 ? `Connected directly to ${count} ${count === 1 ? 'device' : 'devices'}. Changes travel over these links and through the page's service.`
    : 'No direct connections. Your changes sync through the page\'s service; this page links directly to the people who open it.';
  if (report.error) text += ' Connection details could not be read; select Refresh to try again.';
  if (report.limited) text += ' Some connections were left out.';
  return text;
}

/** The standard menu renders only the bounded local report, never peer identities. */
export function mountTransportInspector(transport: RuntimeTransport): { element: HTMLElement; open(): void; close(): void } {
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string) => {
    const node = document.createElement(tag); if (className) node.className = className; if (text) node.textContent = text; return node;
  };
  const section = make('section', 'stack'); section.setAttribute('aria-label', 'Application connections');
  const heading = make('strong', undefined, 'Application connections');
  const summary = make('p', 'muted'); summary.setAttribute('aria-live', 'polite'); summary.setAttribute('aria-atomic', 'true');
  const list = make('ul', 'conn-list'); list.setAttribute('aria-label', 'Direct connections');
  const refresh = make('button', 'btn full', 'Refresh'); refresh.type = 'button'; refresh.setAttribute('aria-label', 'Refresh connection details');
  const scope = make('p', 'muted', 'Direct connections carry this page\'s changes, live input and calls between members, peer to peer; the page\'s service notarizes and relays what no link reaches. Read on this device; nothing is polled or probed over the network.');
  section.append(heading, summary, list, scope, refresh);
  let disposed = false, reading = false;
  const render = (report: TransportDiagnosticReport) => {
    if (disposed) return;
    summary.textContent = connectionSummary(report);
    list.replaceChildren();
    const counters = { member: 0, device: 0 };
    for (const link of report.connections) {
      const name = peerName(link, counters);
      const item = make('li', 'conn-item');
      const title = make('strong', 'conn-name', name);
      // Same signed fact and wording as the Devices view's Admin badge.
      if (link.peer.administrator) { const badge = make('span', 'pill accent', 'Admin'); badge.title = 'Administrator: can approve and remove devices and change access settings'; title.append(' ', badge); }
      item.append(title, make('p', 'conn-route', route(link)));
      list.append(item);
    }
    list.hidden = report.connections.length === 0;
    refresh.disabled = reading || report.state !== 'available';
  };
  const read = async () => {
    if (disposed || reading || transport.status().state !== 'available') return;
    reading = true; refresh.disabled = true;
    try { await transport.refresh(); }
    finally { reading = false; if (!disposed) render(transport.status()); }
  };
  refresh.addEventListener('click', () => { void read(); });
  const off = transport.onChange(render);
  return { element: section, open() { void read(); }, close() { disposed = true; off(); section.remove(); } };
}
