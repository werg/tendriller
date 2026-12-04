import { el, toast } from '../ui/design.mjs';
import { passkeyButton, passkeyScope, passkeySupported } from './passkey.mjs';

export async function openHomeRecoveryDialog({mode, enabled, configuration, session}) {
  const inboxOnly = mode === 'inbox';
  const opening = mode === 'open' || inboxOnly;
  const call = (name, ...args) => session.extensions.call('homeRecovery.' + name, args);
  let methods;
  if (inboxOnly) {
    try {
      methods = await call('methods');
      if (methods.hosted) {
        await call('openHosted', true);
        return true;
      }
    } catch { /* Offer the user's other methods if account storage is unavailable. */ }
  }
  const dialog = el('dialog', { ariaLabel: opening ? 'Recover Home' : 'Home recovery' });
  const status = el('p.ds-muted', { role: 'status' });
  const buttons = el('div.home-bounce-actions');
  const code = el('input', { type: 'password', autocomplete: 'off', spellcheck: false, ariaLabel: 'Home recovery code' });
  const readCode = () => code.value.replace(/[-\s]/gu, '').toLowerCase();
  if (!opening && !enabled) {
    code.readOnly = true;
    code.type = 'text';
    code.value = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('').match(/.{8}/gu).join('-');
  }
  const save = (options, credential = readCode()) => call(enabled ? 'saveMethod' : 'enable', credential, options);
  let busy = false, passkey, success = false;
  const closed = new Promise(resolve => dialog.addEventListener('close', () => resolve(success), {once:true}));
  const closeButton = el('button.ds-btn.ghost', {type: 'button', onclick: () => dialog.close()}, 'Close');
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  async function run(work, message) {
    if (busy) return;
    busy = true;
    closeButton.disabled = true;
    buttons.inert = true;
    details.inert = true;
    status.textContent = 'Working…';
    try { const result = await work(); success = true; dialog.close(); toast(typeof message === 'function' ? message(result) : message); }
    catch (error) { status.textContent = error.message || 'Recovery failed. Try again.'; }
    finally { busy = false; buttons.inert = false; details.inert = false; closeButton.disabled = false; }
  }
  const button = (label, work, message) => el('button.ds-btn.secondary', { type: 'button', onclick: () => run(work, message) }, label);
  const details = el('details', { open: !enabled && !opening },
    el('summary', 'Recovery code'), el('p', code.readOnly
      ? 'Save this code somewhere private. It restores full Home management, including access and recovery settings. It stays valid until you replace or disable it.'
      : 'Enter your saved code to recover Home or add another method.'), code);
  const accountInfo = el('p.ds-muted');
  dialog.append(el('h2', opening ? 'Recover Home' : 'Home recovery'), accountInfo, details, buttons, status, closeButton);
  dialog.addEventListener('close', () => { code.value = ''; passkey?.close(); dialog.remove(); }, {once: true});
  document.body.append(dialog);
  dialog.showModal();
  const recovered = 'Home recovered. This device can manage access and recovery.';
  const stored = 'Your Home recovery method is ready.';
  try { methods ??= await call('methods'); }
  catch { status.textContent = 'Account storage is unavailable. You can still use a saved code.'; }
  if (!dialog.open) return;
  accountInfo.textContent = methods?.hosted
    ? 'Account recovery is on. Tendriller can restore full Home management and read the private content linked to recovery. You can delete the account copy below.'
    : !methods?.accountStorage ? 'Save a recovery code to open this Home on a new device.'
    : 'Account recovery lets Tendriller restore full Home management and read the private content linked to recovery. Use a passkey or a saved code to keep the recovery key private.';
  if (opening) {
    if (methods?.hosted) buttons.append(button('Recover with my account', () => call('openHosted', inboxOnly), recovered));
    buttons.append(button('Use my saved code', () => call('open', readCode(), inboxOnly), recovered));
    details.open = !methods?.hosted && !methods?.passkey;
  } else {
    if (methods?.accountStorage && !methods.hosted) {
      const storeAccount = button('Store recovery with my account', () => save({hosted: true}), stored);
      (enabled ? details : buttons).append(storeAccount);
    }
    if (!enabled) details.append(button('I saved my code', () => save({}), stored));
    if (!enabled && methods?.accountStorage) details.open = false;
    if (methods?.hosted) buttons.append(button('Delete account copy', () => call('removeHosted'), 'Account recovery copy deleted.'));
    if (enabled) {
      details.open = !methods?.hosted && !methods?.passkey;
      buttons.append(el('details', el('summary', 'Turn off Home recovery'),
        el('p', 'Your recovery methods will stop working. This rotates their Home keys and deletes any account and passkey copies.'),
        button('Disable all recovery methods', () => call('disable'), result =>
          result?.pendingRotations?.length
            ? 'Home recovery is off. Open the remaining private areas on an authorized device to finish updating their keys.'
            : 'Home recovery disabled.')));
    }
  }
  const scope = passkeyScope(configuration);
  const addAccountWithPasskey = !opening && enabled && methods?.passkey && !methods.hosted && methods.accountStorage;
  if (methods?.passkeyStorage && (opening ? methods.passkey : !methods.passkey || addAccountWithPasskey) && scope !== 'off' && await passkeySupported() && dialog.open) {
    passkey = passkeyButton({ scope, serviceOrigin: configuration.serviceOrigin, logId: session.logId,
      mode: opening || addAccountWithPasskey ? 'unlock' : 'setup',
      label: addAccountWithPasskey ? 'Store recovery with my account using my passkey' : undefined,
      onSecret: prf => run(() => {
        if (opening) return call('openPasskey', prf, inboxOnly);
        if (addAccountWithPasskey) return save({hosted:true}, {passkey:prf});
        return save({passkey:prf}, methods.hosted ? {hosted:true} : readCode());
      }, opening ? recovered : stored),
      onError: (reason, error) => { status.textContent = error?.message || (reason === 'cancelled' ? 'Passkey request cancelled.' : 'This passkey could not unlock Home.'); },
    });
    buttons.append(passkey.element);
  }
  return closed;
}
