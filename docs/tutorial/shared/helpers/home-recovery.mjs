import { el, toast, copyButton } from '../ui/design.mjs';
import { passkeyButton, passkeyScope, passkeySupported } from './passkey.mjs';

/** Set up one recovery method, keeping the seed in this dialog across retries. */
async function setupHomeRecovery({enabled, configuration, session, logId, onComplete, methods, continueLabel, getDevice}) {
  async function readyDevice() {
    if (!session) ({session, configuration, logId} = await getDevice());
  }
  const call = (name, ...args) => session.extensions.call('homeRecovery.' + name, args);
  const dialog = el('dialog.home-access-setup', {'aria-labelledby':'home-access-title'});
  const title = el('h2', {id:'home-access-title', tabIndex:-1});
  const body = el('div.home-access-body');
  const status = el('p.ds-muted', {role:'status'});
  const action = (label, work, secondary = false) => el('button.ds-btn' + (secondary ? '.secondary' : ''), {type:'button', onclick:work}, label);
  const close = action(continueLabel || (onComplete ? 'Continue later' : 'Close'), () => dialog.close(), true);
  dialog.append(title, body, status, close);
  document.body.append(dialog);
  dialog.showModal();
  let seed, broker, busy = false, savedMethod, success = false;
  const closed = new Promise(resolve => dialog.addEventListener('close', () => {
    seed = undefined;
    broker?.close();
    dialog.remove();
    resolve(success);
  }, {once:true}));
  dialog.addEventListener('cancel', event => { if (close.disabled) event.preventDefault(); });
  function screen(heading, ...children) {
    broker?.close();
    broker = undefined;
    title.textContent = heading;
    body.replaceChildren(...children);
    status.textContent = '';
    title.focus();
  }
  async function save(method, operation) {
    if (busy || !dialog.open) return;
    busy = true;
    body.inert = true;
    status.textContent = session ? 'Saving your choice…' : 'Opening your Home to save this choice…';
    try {
      await readyDevice();
      if (!dialog.open) return;
      close.disabled = true;
      status.textContent = 'Saving your choice…';
      if (!savedMethod) {
        await operation();
        savedMethod = method;
      }
      await onComplete?.(savedMethod);
      success = true;
      dialog.close();
      toast('Your Home recovery method is ready.');
    } catch (error) {
      if (savedMethod) screen('Finish setting up Home', action('Try again', () => save(savedMethod)));
      status.textContent = error.message || 'Could not save your choice. Try again.';
    } finally { busy = false; body.inert = false; close.disabled = false; }
  }
  const recoverySeed = () => seed ??= Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('');
  const enable = (method, options) => save(method, async () => {
    await call('enable', recoverySeed(), {...options, expectedEnrollment:methods.enrollment ?? null});
  });
  const back = callback => action('Back', callback, true);
  let canPasskey;
  function showCode() {
    const field = el('input.ds-input', {readOnly:true, ariaLabel:'Home recovery code', value:recoverySeed().match(/.{8}/gu).join('-')});
    screen('Save your recovery code', el('p', 'Keep this code somewhere you can reach if you lose this device. Anyone with it can manage your Home and open its connected private pages.'),
      field, copyButton(() => field.value, {label:'Copy code'}), action('I saved my code', () => enable('code', {})), back(privateMethods));
  }
  function privateMethods() {
    screen('Keep your recovery key private', el('p', canPasskey
      ? 'Use a synced passkey on your devices, or keep a recovery code yourself.'
      : 'Keep a recovery code to open Home on another device.'));
    if (canPasskey) {
      const slot = el('span.ds-muted', {role:'status'}, 'Preparing passkey…');
      body.append(slot);
      void (async () => {
        await readyDevice();
        if (!dialog.open || !slot.isConnected) return;
        broker = passkeyButton({ scope:passkeyScope(configuration), serviceOrigin:configuration.serviceOrigin, logId, mode:'setup',
          onSecret:prf => enable('passkey', {passkey:prf}),
          onError:() => { status.textContent = 'Passkey setup did not finish. Try again or choose a recovery code.'; },
          onUnsupported:() => { status.textContent = 'Use a recovery code on this browser.'; }
        });
        slot.replaceWith(broker.element);
      })().catch(error => { if (slot.isConnected) slot.textContent = error.message || 'Passkey unavailable.'; });
    }
    body.append(action('Use a recovery code', showCode, canPasskey));
    if (methods.accountStorage) body.append(back(chooseMethod));
  }
  /**
   * Trusted contacts: invite them now (they accept in their own Home); Home's Recovery settings
   * turn them on once enough accepted. Until then a passkey or recovery code keeps Home recoverable.
   */
  function trustedContacts() {
    const name = el('input.ds-input', {type:'text', placeholder:'Name (Ana)', maxLength:64, ariaLabel:'Contact name'});
    const email = el('input.ds-input', {type:'email', placeholder:'Their email', ariaLabel:'Contact email'});
    const sent = el('ul.home-access-invites', {ariaLabel:'Invited contacts'});
    const invite = async () => {
      if (!email.value.trim()) { status.textContent = 'Enter their email address: they accept in their own Home.'; return; }
      try {
        await readyDevice();
        await session.extensions.call('homeGuardians.invite', [{email:email.value.trim(), label:name.value.trim()}]);
        sent.append(el('li', `${name.value.trim() || email.value.trim()}: invited`));
        name.value = ''; email.value = '';
        status.textContent = sent.children.length >= 3 ? 'Three contacts invited. You can choose how many must help once they accept.' : 'Invited. Two or three contacts work well.';
      } catch (error) { status.textContent = error.message || 'Could not invite. Try again.'; }
    };
    screen('Choose your trusted contacts',
      el('p', 'Invite two or three people you trust who use Tendriller. Each accepts in their own Home; once enough have, turn them on in Home’s Recovery settings.'),
      el('p.ds-muted', 'Any two of them together can restore your Home after a day’s wait, during which any of your devices can cancel. They never see your data.'),
      name, email, action('Invite', invite), sent,
      el('p', 'Until they accept, keep a passkey or a recovery code.'),
      action('Next: passkey or recovery code', privateMethods), back(chooseMethod));
  }
  // One choice, three options, each with its trade-off in one line; the details wait behind a disclosure
  const option = (heading, line, work, badge = null) => el('button.home-access-option', {type:'button', onclick:work},
    el('span.home-access-option-title', heading, ...(badge ? [el('span.home-access-badge', badge)] : [])),
    el('span.home-access-option-line', line));
  function chooseMethod() {
    if (!methods.accountStorage) return privateMethods();
    screen('How should your other devices open Home?',
      el('p', 'Your Home holds the keys to your private pages. It opens them on any device you sign in on, even when nothing else is running.'),
      option('Sign in and it opens', 'Easiest. Tendriller keeps a recovery copy, so the service could open your Home.', () => enable('hosted', {hosted:true}), 'Recommended'),
      option('Only I hold the key', 'Use a passkey or a recovery code. If you lose both, nobody can recover your Home.', privateMethods),
      option('Trusted contacts', 'People you trust restore your Home together, after a day’s wait any of your devices can cancel. They never see your data.', trustedContacts),
      el('details.home-access-more', el('summary', 'What’s the difference?'),
        el('p', 'With a recovery copy, a new device opens Home as soon as you sign in. Tendriller stores the copy encrypted and releases it only to your signed-in devices, but the service itself could use it.'),
        el('p', 'With a passkey or recovery code, only you can open Home on a new device. Tendriller can’t read your private pages, and can’t help if you lose them.'),
        el('p', 'With trusted contacts, any two of three people you choose (or the number you pick) can let a new device of yours in. They must use Tendriller and accept in their own Home; the wait gives your devices a day to cancel a request that isn’t yours.'),
        el('p', 'You can change this later in Home’s settings.')));
  }
  async function load() {
    screen('Choose your Home recovery', el('p', 'Checking available methods…'));
    try {
      methods ??= await call('methods');
      canPasskey = methods.passkeyStorage && passkeyScope(configuration) !== 'off' && await passkeySupported();
      if (!dialog.open) return;
      if (!enabled && !methods.enrollment) return chooseMethod();
      if (methods.hosted || methods.passkey) {
        const method = methods.hosted ? 'hosted' : 'passkey';
        screen('Your recovery is ready', el('p', methods.hosted ? 'Your account already has a recovery copy for this Home.' : 'Your passkey is already set up for this Home.'),
          action('Continue', () => save(method, async () => {})));
      } else {
        const code = el('input.ds-input', {type:'password', ariaLabel:'Home recovery code', autocomplete:'off'});
        screen('Finish your recovery setup', el('p', 'If you saved a recovery code, enter it here. You can also choose a new method from this device.'),
          code, action('Continue', () => save('code', () => call('saveMethod', code.value.replace(/[-\s]/gu,'').toLowerCase(), {}))),
          action('Choose a new recovery method', chooseMethod, true));
      }
    } catch (error) {
      if (dialog.open) screen('Could not load recovery options', el('p', error.message || 'Check your connection.'), action('Try again', load));
    }
  }
  void load();
  return closed;
}

export async function openHomeRecoveryDialog(options) {
  const {mode, enabled, configuration, session, logId} = options;
  if (mode === 'setup' || (mode === 'settings' && !enabled)) return setupHomeRecovery(options);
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
  const save = (options, credential = readCode()) => call('saveMethod', credential, options);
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
  const details = el('details', el('summary', 'Recovery code'), el('p', 'Enter your saved code to recover Home or add another method.'), code);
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
      details.append(storeAccount);
    }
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
    passkey = passkeyButton({ scope, serviceOrigin: configuration.serviceOrigin, logId,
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
