// The Invite dialog of a shared window: its link (`#/window/<id>`, desktop-links.ts), a Copy
// button and a QR code for a phone. The QR code comes from the runtime's own encoder
// (`window.tendril.qrSvg`); nothing leaves the browser.

export interface InviteOptions {
  url: string;
  title: string;
  note: string;
  caption?: string;
}

interface TendrilQrGlobal {
  tendril?: {
    qrSvg?: (url: string, options: { sizePx: number; label: string }) => string | null;
  };
}

let dialog: HTMLDialogElement | undefined;

function build(): void {
  const built = dialog = document.createElement('dialog');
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
  // Present in the markup above
  const input = dialog.querySelector('input') as HTMLInputElement;
  input.addEventListener('focus', () => input.select());
  (dialog.querySelector('[data-invite=copy]') as HTMLElement).addEventListener('click', async event => {
    const button = event.currentTarget as HTMLElement;
    try {
      await navigator.clipboard.writeText(input.value);
      button.textContent = 'Copied';
    } catch {
      input.focus();
      button.textContent = 'Press Ctrl+C to copy';
    }
  });
  dialog.addEventListener('click', event => { if (event.target === built) built.close(); });
  document.body.append(dialog);
}

/**
 * Show the link `url` to window `title`, with `note` saying who can use it. `caption` replaces the
 * line under the QR code (the desktop's own invite opens the page, not a window).
 */
export function showInvite({ url, title, note, caption = 'Scan with a phone camera to open this window there.' }: InviteOptions): void {
  if (!dialog) build();
  const shown = dialog as HTMLDialogElement;
  const part = (selector: string): PageElement => shown.querySelector(selector) as PageElement;
  part('#invite-title').textContent = `Invite someone to ${title}`;
  part('.invite-note').textContent = note;
  part('input').value = url;
  part('[data-invite=copy]').textContent = 'Copy link';
  const qr = part('.invite-qr');
  let svg: string | null = null;
  try { svg = (globalThis as unknown as TendrilQrGlobal).tendril?.qrSvg?.(url, { sizePx: 184, label: caption }) ?? null; } catch { svg = null; }
  if (svg) {
    qr.innerHTML = svg;
    const small = document.createElement('small');
    small.textContent = caption;
    qr.append(small);
  } else qr.replaceChildren();
  qr.hidden = !svg;
  (document.fullscreenElement ?? document.body).append(shown);
  if (!shown.open) shown.showModal();
}
