// The Invite dialog of a shared window: its link (`#/window/<id>`, desktop-links.mjs), a Copy
// button and a QR code for a phone. The QR code comes from the runtime's own encoder
// (`window.tendril.qrSvg`); nothing leaves the browser.

let dialog;

function build() {
  dialog = document.createElement('dialog');
  dialog.className = 'invite-dialog';
  dialog.setAttribute('aria-labelledby', 'invite-title');
  dialog.innerHTML = `
    <form method="dialog">
      <h2 id="invite-title"></h2>
      <p class="invite-note"></p>
      <div class="invite-row">
        <input type="text" readonly aria-label="Link to this window" spellcheck="false">
        <button type="button" class="primary" data-invite="copy">Copy link</button>
      </div>
      <div class="invite-qr"></div>
      <div class="invite-actions"><button value="close">Done</button></div>
    </form>`;
  const input = dialog.querySelector('input');
  input.addEventListener('focus', () => input.select());
  dialog.querySelector('[data-invite=copy]').addEventListener('click', async event => {
    const button = event.currentTarget;
    try {
      await navigator.clipboard.writeText(input.value);
      button.textContent = 'Copied';
    } catch {
      input.focus();
      button.textContent = 'Press Ctrl+C to copy';
    }
  });
  dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
  document.body.append(dialog);
}

/**
 * Show the link `url` to window `title`, with `note` saying who can use it. `caption` replaces the
 * line under the QR code (the desktop's own invite opens the page, not a window).
 */
export function showInvite({ url, title, note, caption = 'Scan with a phone camera to open this window there.' }) {
  if (!dialog) build();
  dialog.querySelector('#invite-title').textContent = `Invite someone to ${title}`;
  dialog.querySelector('.invite-note').textContent = note;
  dialog.querySelector('input').value = url;
  dialog.querySelector('[data-invite=copy]').textContent = 'Copy link';
  const qr = dialog.querySelector('.invite-qr');
  let svg = null;
  try { svg = globalThis.tendril?.qrSvg?.(url, { sizePx: 184, label: caption }) ?? null; } catch { svg = null; }
  if (svg) {
    qr.innerHTML = svg;
    const small = document.createElement('small');
    small.textContent = caption;
    qr.append(small);
  } else qr.replaceChildren();
  qr.hidden = !svg;
  (document.fullscreenElement ?? document.body).append(dialog);
  if (!dialog.open) dialog.showModal();
}
