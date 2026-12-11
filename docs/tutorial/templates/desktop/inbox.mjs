const lastInboxSig = new WeakMap();

/** Render signed notices only. Approving records a decision; nothing runs the requested command. */
export function renderDesktopInbox({ root, count, mail, sudo, canDecide, decide, onError }) {
  const sig = `${canDecide ? 1 : 0}|${sudo.map(r => `${r.id}:${r.status}`).join(',')}|${mail.map(m => `${m.from?.author}:${m.timeMs}:${m.to}`).join(',')}`;
  if (lastInboxSig.get(root) === sig) return;
  lastInboxSig.set(root, sig);
  count.textContent = String(mail.length + sudo.length);
  const expanded = new Set([...root.querySelectorAll('details[open]')].map(card => card.dataset.message));
  const cards = [];
  for (const request of sudo) {
    const card = document.createElement('div');
    card.className = 'inbox-card sudo';
    const title = document.createElement('div');
    title.textContent = `${request.requestedBy.user} requested: ${request.argv.join(' ')}`;
    const actions = document.createElement('div');
    actions.className = 'inbox-actions';
    if (request.status === 'pending' && canDecide) {
      for (const [action, label] of [['approve', 'Approve Request'], ['deny', 'Deny Request']]) {
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.sudoAction = action;
        button.textContent = label;
        button.onclick = async () => {
          for (const control of actions.children) control.disabled = true;
          try { await decide(action, request.id); }
          catch (error) { onError(error); }
          finally { for (const control of actions.children) control.disabled = false; }
        };
        actions.append(button);
      }
    } else {
      actions.textContent = request.status === 'approved' ? 'Approved · not executed' : request.status;
    }
    card.append(title, actions);
    cards.push(card);
  }
  for (const message of mail) {
    const card = document.createElement('details');
    card.className = 'inbox-card';
    card.dataset.message = `${message.from.author}:${message.timeMs}:${message.to}`;
    card.open = expanded.has(card.dataset.message);
    const heading = document.createElement('summary');
    heading.textContent = `Mail from ${message.from.user} to ${message.to}`;
    const body = document.createElement('p');
    body.textContent = message.body;
    card.append(heading, body);
    cards.push(card);
  }
  root.replaceChildren(...(cards.length ? cards : ['No mail or sudo requests']));
}
