import { waitingApprovalWords } from './approval-words.mjs';
import { branded } from './brand.mjs';
import { el, toast, copyButton } from '../ui/design.mjs';
import { passkeyButton, passkeyScope, passkeySupported } from './passkey.mjs';

/** @typedef {import('@tendriller/core/page-session').PageSession} PageSession */
/** @typedef {import('@tendriller/core/log-home').RecoveryMethods} RecoveryMethods */
/** The page configuration, as far as recovery reads it. @typedef {{ readonly serviceOrigin?: string, readonly passkey?: unknown }} RecoveryConfiguration */
/** An admitted Home device. @typedef {{ session: PageSession, configuration: RecoveryConfiguration, logId: string }} HomeDevice */
/**
 * @typedef {object} HomeRecoveryOptions
 * @property {'setup' | 'renew' | 'settings' | 'open' | 'inbox'} mode `setup` (or `settings` while recovery is off) walks
 *   through choosing a method; `renew` the same for a new one in place of the earlier; `open` and `inbox` recover Home on this device.
 * @property {boolean} [enabled] Recovery is already on.
 * @property {RecoveryConfiguration} configuration
 * @property {PageSession} [session] Absent in `setup` while the device is still opening: then `getDevice`.
 * @property {string} [logId]
 * @property {(method: 'hosted' | 'passkey' | 'code') => unknown} [onComplete] `setup`: awaited once a method is saved.
 * @property {RecoveryMethods} [methods] `setup`: the account's recovery copies, if already read.
 * @property {string} [continueLabel]
 * @property {() => Promise<HomeDevice | null>} [getDevice]
 * @property {HTMLElement | null} [container] `setup`: render here instead of in a dialog.
 * @property {'hosted' | 'private' | 'contacts' | null} [initialMethod]
 * @property {string | null} [destination] What opens once this is done, named in the headings.
 */

/**
 * Set up one recovery method, keeping the seed in this dialog across retries.
 * @param {HomeRecoveryOptions} options
 * @returns {Promise<boolean>} Whether a method was set up.
 */
async function setupHomeRecovery({mode, enabled, configuration, session, logId, onComplete, methods, continueLabel, getDevice, container = null, initialMethod = null, destination = null}) {
  async function readyDevice() {
    if (session) return;
    const device = await getDevice?.();
    if (!device) throw new Error('Home is not open on this device yet.');
    ({session, configuration, logId} = device);
  }
  const call = (/** @type {string} */ name, /** @type {unknown[]} */ ...args) => /** @type {PageSession} */ (session).extensions.call('homeRecovery.' + name, args);
  const inline = Boolean(container);
  const dialog = inline ? null : el('dialog.home-access-setup', {'aria-labelledby':'home-access-title'});
  const eyebrow = el('span.home-access-eyebrow');
  const title = el(inline ? 'h1' : 'h2', {id:'home-access-title', tabIndex:-1});
  const head = el('div.home-access-head', eyebrow, title);
  const body = el('div.home-access-body');
  const status = el('p.ds-muted.home-access-status', {role:'status'});
  const action = (/** @type {string} */ label, /** @type {() => unknown} */ work, secondary = false) => el('button.ds-btn' + (secondary ? '.secondary' : ''), {type:'button', onclick:work}, label);
  /** @typedef {'hosted' | 'passkey' | 'code'} Method */
  /** @type {string | undefined} */
  let seed;
  // The service was sent this seed ("Automatic"): a key only the person holds needs another
  let shared = false;
  /** @type {import('./passkey.mjs').PasskeyButton | undefined} */
  let broker;
  /** @type {Method | undefined} */
  let savedMethod;
  let busy = false, success = false, active = true, ready = mode === 'renew' ? 'Your new recovery method is ready. The earlier code no longer works.' : 'Your Home recovery method is ready.';
  /** @type {(ok: boolean) => void} */
  let resolveClosed;
  const closed = /** @type {Promise<boolean>} */ (new Promise(resolve => { resolveClosed = resolve; }));
  function dismiss(ok = success) {
    if (!active) return;
    active = false;
    seed = undefined;
    broker?.close();
    broker = undefined;
    if (dialog) {
      if (dialog.open) dialog.close();
      dialog.remove();
    }
    resolveClosed(ok);
  }
  const close = el(inline ? 'button.home-first-run-skip' : 'button.ds-btn.secondary', {type:'button', onclick:() => dismiss(false)},
    continueLabel || (onComplete ? 'Skip for now' : 'Close'));
  const foot = el('div.home-access-foot', close);
  if (inline) {
    /** @type {HTMLElement} */ (container).replaceChildren(head, body, status, foot);
  } else {
    const shown = /** @type {HTMLDialogElement} */ (dialog);
    shown.append(head, body, status, foot);
    document.body.append(shown);
    shown.showModal();
    shown.addEventListener('close', () => dismiss(success), {once:true});
    shown.addEventListener('cancel', event => { if (close.disabled) event.preventDefault(); });
  }
  function screen(/** @type {string} */ heading, /** @type {(Node | string)[]} */ ...children) {
    broker?.close();
    broker = undefined;
    eyebrow.textContent = '';
    eyebrow.hidden = true;
    title.textContent = heading;
    body.replaceChildren(...children);
    status.textContent = '';
    title.focus();
  }
  function setEyebrow(/** @type {string} */ text) {
    eyebrow.textContent = text || '';
    eyebrow.hidden = !text;
  }
  function progress(/** @type {number} */ step, /** @type {string} */ message) {
    status.textContent = message;
    for (const [index, item] of body.querySelectorAll('.home-setup-steps li').entries()) {
      item.classList.toggle('done', index < step);
      item.classList.toggle('current', index === step);
    }
  }
  /**
   * @param {Method} method
   * @param {() => unknown} [operation] Absent to finish a method already saved.
   */
  async function save(method, operation) {
    if (busy || !active) return;
    busy = true;
    body.inert = true;
    progress(0, session ? 'Saving your choice…' : 'Connecting this device…');
    try {
      await readyDevice();
      if (!active) return;
      close.disabled = true;
      progress(1, method === 'hosted' ? 'Setting up automatic unlock…' : 'Saving your choice…');
      if (!savedMethod) {
        await /** @type {() => unknown} */ (operation)();
        savedMethod = method;
      }
      if (onComplete) progress(2, 'Confirming your choice…');
      await onComplete?.(savedMethod);
      success = true;
      if (!inline) toast(ready);
      dismiss(true);
    } catch (error) {
      if (savedMethod) {
        screen('Finish setting up access',
          el('p.ds-muted', 'Your choice is saved on this device, but we could not finish syncing yet.'),
          el('div.home-access-actions', action('Try again', () => save(/** @type {Method} */ (savedMethod)))));
      } else if (method === 'hosted' && initialMethod === 'hosted') {
        screen('Could not finish automatic sign-in',
          el('p.ds-muted', /** @type {Error} */ (error).message || 'Check your connection and try again, or pick another option.'),
          el('div.home-access-actions',
            action('Try again', () => autoHosted()),
            action('Choose another option', chooseMethod, true)));
      }
      status.textContent = /** @type {Error} */ (error).message || 'Could not save your choice. Try again.';
    } finally { busy = false; body.inert = false; close.disabled = false; }
  }
  const newSeed = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('');
  const recoverySeed = () => seed ??= newSeed();
  /** A seed the service never saw. */
  const ownSeed = () => { if (shared) { seed = undefined; shared = false; reread = true; } return recoverySeed(); };
  /** An attempt that failed may have set its method up all the same: the next one replaces what is there now. */
  let reread = false;
  // Every screen is shown by `load` or later, once `methods` has been read
  const known = () => /** @type {RecoveryMethods} */ (methods);
  const enable = (/** @type {Method} */ method, /** @type {{ hosted?: boolean, passkey?: string }} */ options) => save(method, async () => {
    const own = method === 'hosted' ? recoverySeed() : ownSeed();
    if (method === 'hosted') shared = true;
    if (reread) { methods = /** @type {RecoveryMethods} */ (await call('methods')); reread = false; }
    const {proposed} = /** @type {{ proposed?: unknown }} */ (await call('enable', own, {...options, expectedEnrollment:known().enrollment ?? null}) ?? {});
    if (proposed) {
      // Where several people approve access changes, the code counts once they confirmed it: until then the service's keys stay
      ready = 'Keep this code. It works once the other approvers confirm it, under Approvals for access changes.';
      if (method !== 'hosted' && known().passkeyStorage) ready += branded(' After that, choose “Only I hold the key” again, and Tendriller’s own keys go.');
      return;
    }
    if (method === 'hosted') return;
    // "Only I hold the key": the service gives up its keys to Home and the private pages too
    progress(1, branded('Taking Tendriller’s keys off your Home and private pages…'));
    await /** @type {PageSession} */ (session).extensions.call('hostKeys.leave', []);
  });
  const back = (/** @type {() => unknown} */ callback, label = 'Back') => action(label, callback, true);
  /** @type {boolean | undefined} */
  let canPasskey;
  function autoHosted() {
    screen(destination ? `Opening ${destination}` : 'Setting up automatic unlock',
      el('ol.home-setup-steps', {ariaHidden:'true'},
        ...['Connect', 'Unlock', 'Confirm'].map(label => el('li', el('span'), label))));
    void enable('hosted', {hosted:true});
  }
  function showCode() {
    const field = el('input.ds-input.home-code-field', {readOnly:true, ariaLabel:'Home recovery code', value:(ownSeed().match(/.{8}/gu) ?? []).join('-')});
    screen('Save your recovery code',
      el('p.ds-muted', 'Store this code somewhere safe (like a password manager or notebook). It unlocks your private pages on a new device.'),
      field,
      el('div.home-access-actions',
        copyButton(() => field.value, {label:'Copy code'}),
        action('I saved my code', () => enable('code', {})),
        back(privateMethods)));
    setEyebrow('Private key');
  }
  function privateMethods() {
    screen('Keep the recovery key yourself',
      el('p.ds-muted', canPasskey
        ? 'Protect your pages with a synced passkey (Face ID, Touch ID, or password manager), or save a recovery code yourself.'
        : 'Save a recovery code to unlock your private pages on another device.'),
      el('p.ds-muted', {dataset:{section:'host-keys'}}, branded(!known().passkeyStorage
        // Home asks for approval of each device: it keeps no key to a page, so the service's is what opens one on a new device
        ? 'This Home asks for approval of each device. Tendriller still keeps keys to those private pages that don’t, so that they open on your new devices. You can turn that off for each page.'
        : 'From then on Tendriller keeps no key to your Home or your private pages, new ones included. A new device opens them through your Home, somebody else with an invite link. What was written before could be read until now.')));
    setEyebrow('Private key');
    const buttons = el('div.home-access-actions');
    if (canPasskey) {
      const slot = el('span.ds-muted', {role:'status'}, 'Preparing passkey…');
      buttons.append(slot);
      void (async () => {
        await readyDevice();
        if (!active || !slot.isConnected) return;
        broker = passkeyButton({ scope:passkeyScope(configuration), serviceOrigin:configuration.serviceOrigin, logId:/** @type {string} */ (logId), mode:'setup',
          onSecret:prf => enable('passkey', {passkey:prf}),
          onError:() => { status.textContent = 'Passkey setup did not finish. Try again or use a recovery code.'; },
          onUnsupported:() => { status.textContent = 'Use a recovery code on this browser.'; }
        });
        slot.replaceWith(broker.element);
      })().catch((/** @type {Error} */ error) => { if (slot.isConnected) slot.textContent = error.message || 'Passkey unavailable.'; });
    }
    buttons.append(action('Use a recovery code', showCode, canPasskey));
    if (known().accountStorage && !(mode === 'renew' && initialMethod === 'private')) buttons.append(back(chooseMethod, 'Other options'));
    body.append(buttons);
  }
  /**
   * Trusted contacts: invite them now (they accept in their own Home); Home's Recovery settings
   * turn them on once enough accepted. Until then a passkey or recovery code keeps Home recoverable.
   */
  function trustedContacts() {
    const name = el('input.ds-input', {type:'text', placeholder:'Name (e.g. Ana)', maxLength:64, ariaLabel:'Contact name'});
    const email = el('input.ds-input', {type:'email', placeholder:'Their email address', ariaLabel:'Contact email'});
    const sent = el('ul.home-access-invites', {ariaLabel:'Invited contacts'});
    const invite = async () => {
      if (!email.value.trim()) { status.textContent = 'Enter their email address: they accept in their own Home.'; return; }
      try {
        await readyDevice();
        await /** @type {PageSession} */ (session).extensions.call('homeGuardians.invite', [{email:email.value.trim(), label:name.value.trim()}]);
        sent.append(el('li', `${name.value.trim() || email.value.trim()}: invited`));
        name.value = ''; email.value = '';
        status.textContent = sent.children.length >= 3 ? 'Three contacts invited. You can turn them on once they accept.' : 'Invited. Two or three contacts work well.';
      } catch (error) { status.textContent = /** @type {Error} */ (error).message || 'Could not invite. Try again.'; }
    };
    screen('Choose trusted contacts',
      el('p.ds-muted', 'Invite two or three people you trust. Once they accept, any two of them can help you unlock a new device after a 24-hour waiting period — without ever seeing your data.'),
      el('div.home-access-fields', name, email),
      el('div.home-access-actions', action('Send invite', invite)),
      sent,
      el('p.ds-muted', 'Until they accept, set up a passkey or recovery code as a fallback.'),
      el('div.home-access-actions',
        action('Next: passkey or recovery code', privateMethods),
        back(chooseMethod, 'Other options')));
    setEyebrow('Social recovery');
  }
  // Clean two-choice surface; trusted contacts and deeper privacy details live under More options.
  let optSeq = 0;
  /**
   * @param {string} heading
   * @param {string} line
   * @param {() => unknown} work
   * @param {{ badge?: string | null, primary?: boolean, compact?: boolean }} [look]
   */
  const option = (heading, line, work, {badge = null, primary = false, compact = false} = {}) => {
    const descId = `home-opt-desc-${++optSeq}`;
    return el('button.home-access-option' + (primary ? '.primary' : '') + (compact ? '.compact' : ''),
      {type:'button', onclick:work, 'aria-label':heading, 'aria-describedby':descId},
      el('span.home-access-option-copy',
        el('span.home-access-option-title', heading, ...(badge ? [el('span.home-access-badge', badge)] : [])),
        el('span.home-access-option-line', {id:descId}, line)),
      el('span.home-access-option-arrow', {ariaHidden:'true'}, '›'));
  };
  function chooseMethod() {
    if (!known().accountStorage) return privateMethods();
    screen(destination ? `Opening ${destination}` : 'Choose how your devices unlock',
      el('p.ds-muted', 'Choose how your pages unlock across devices.'),
      option('Automatic', 'Your pages unlock whenever you sign in on a device.', () => enable('hosted', {hosted:true}), {badge:'Recommended', primary:true}),
      option('Only I hold the key', 'Unlock new devices with a passkey or recovery code.', privateMethods),
      el('details.home-access-more',
        el('summary', 'More options & how this works'),
        el('div.home-access-more-body',
          option('Trusted contacts', 'Let people you trust help you back in if you lose your devices.', trustedContacts, {compact:true}),
          el('div.home-access-notes',
            el('p', el('strong', 'Automatic: '), branded('Tendriller stores an encrypted backup of your keyring and unlocks it automatically whenever you sign in. It’s the smoothest choice, though the service itself could theoretically open that backup.')),
            el('p', el('strong', 'Only I hold the key: '), branded('Tendriller keeps no key to your Home or your private pages, and cannot help if you lose your devices and your key. A new device opens them through your Home. Only approval for each device rules out that a device is let in as you.')),
            el('p', el('strong', 'Trusted contacts: '), branded('Any two people you choose can approve a new device after a 24-hour cancel window, and never see your data. Tendriller holds their parts of the recovery key only encrypted to them. It could open the parts of a contact whose own Home it keeps a key to.'))))));
  }
  /** @returns {Promise<void>} */
  async function load() {
    screen('Preparing access…', el('div.home-setup-progress', {ariaHidden:'true'}, el('span.home-setup-dot')));
    try {
      if (!methods) { await readyDevice(); methods = /** @type {RecoveryMethods} */ (await call('methods')); }
      // Start automatic unlock immediately. Probe in parallel so the private
      // options are ready if the user changes their mind.
      const support = () => known().passkeyStorage && passkeyScope(configuration) !== 'off' && passkeySupported();
      if (active && !enabled && !methods.enrollment && initialMethod === 'hosted' && methods.accountStorage) {
        autoHosted();
        Promise.resolve(support()).then(value => { canPasskey = value; }).catch(() => {});
        return;
      }
      canPasskey = await support();
      if (!active) return;
      if (mode === 'renew') return initialMethod === 'private' ? privateMethods() : chooseMethod();
      if (!enabled && !methods.enrollment) {
        if (initialMethod === 'private') return privateMethods();
        if (initialMethod === 'contacts') return trustedContacts();
        return chooseMethod();
      }
      if (methods.hosted || methods.passkey) {
        const method = methods.hosted ? 'hosted' : 'passkey';
        if (inline) {
          screen(destination ? `Opening ${destination}` : 'Access is ready',
            el('div.home-setup-progress', {ariaHidden:'true'}, el('span.home-setup-dot')),
            el('p.ds-muted', 'Finishing setup…'));
          void save(method, async () => {});
          return;
        }
        screen('Your access is ready', el('p.ds-muted', methods.hosted ? 'Your account already has automatic sign-in enabled.' : 'Your passkey is already set up.'),
          el('div.home-access-actions', action('Continue', () => save(method, async () => {}))));
      } else {
        const code = el('input.ds-input', {type:'password', ariaLabel:'Home recovery code', autocomplete:'off', placeholder:'Enter your saved recovery code'});
        screen('Finish setting up access', el('p.ds-muted', 'If you saved a recovery code, enter it below — or pick a new option on this device.'),
          code,
          el('div.home-access-actions',
            action('Continue', () => save('code', () => call('saveMethod', code.value.replace(/[-\s]/gu,'').toLowerCase(), {}))),
            action('Choose another option', chooseMethod, true)));
      }
    } catch (error) {
      if (active) screen('Could not load options', el('p.ds-muted', /** @type {Error} */ (error).message || 'Check your connection.'), el('div.home-access-actions', action('Try again', load)));
    }
  }
  void load();
  return closed;
}

/**
 * Set up, change or use Home's recovery.
 * @param {HomeRecoveryOptions} options
 * @returns {Promise<boolean>} Whether a method was set up, changed or used.
 */
export async function openHomeRecoveryDialog(options) {
  const {mode, enabled, configuration} = options;
  if (mode === 'setup' || mode === 'renew' || (mode === 'settings' && !enabled)) return setupHomeRecovery(options);
  const session = /** @type {PageSession} */ (options.session), logId = /** @type {string} */ (options.logId); // only setup runs without them
  const inboxOnly = mode === 'inbox';
  const opening = mode === 'open' || inboxOnly;
  const call = (/** @type {string} */ name, /** @type {unknown[]} */ ...args) => session.extensions.call('homeRecovery.' + name, args);
  /** @type {RecoveryMethods | undefined} */
  let methods;
  if (inboxOnly) {
    try {
      methods = /** @type {RecoveryMethods} */ (await call('methods'));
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
  const save = (/** @type {{ hosted?: boolean, passkey?: string }} */ options, /** @type {string | { hosted?: boolean, passkey?: string }} */ credential = readCode()) => call('saveMethod', credential, options);
  let busy = false, success = false;
  /** @type {import('./passkey.mjs').PasskeyButton | undefined} */
  let passkey;
  let replacing = false;
  const closed = /** @type {Promise<boolean>} */ (new Promise(resolve => dialog.addEventListener('close', () => resolve(replacing ? setupHomeRecovery({...options, mode:'renew', initialMethod:'private'}) : success), {once:true})));
  const closeButton = el('button.ds-btn.ghost', {type: 'button', onclick: () => dialog.close()}, 'Close');
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  /**
   * @param {() => Promise<unknown>} work
   * @param {string | ((result: unknown) => string)} message
   */
  async function run(work, message) {
    if (busy) return;
    busy = true;
    closeButton.disabled = true;
    buttons.inert = true;
    details.inert = true;
    status.textContent = 'Working…';
    try { const result = await work(); success = true; dialog.close(); toast(typeof message === 'function' ? message(result) : message); }
    catch (error) { status.textContent = /** @type {Error} */ (error).message || 'Recovery failed. Try again.'; }
    finally { busy = false; buttons.inert = false; details.inert = false; closeButton.disabled = false; }
  }
  const button = (/** @type {string} */ label, /** @type {() => Promise<unknown>} */ work, /** @type {string | ((result: unknown) => string)} */ message) => el('button.ds-btn.secondary', { type: 'button', onclick: () => run(work, message) }, label);
  const details = el('details', el('summary', 'Recovery code'), el('p', 'Enter your saved code to recover Home or add another method.'), code);
  const accountInfo = el('p.ds-muted');
  dialog.append(el('h2', opening ? 'Recover Home' : 'Home recovery'), accountInfo, details, buttons, status, closeButton);
  dialog.addEventListener('close', () => { code.value = ''; passkey?.close(); dialog.remove(); }, {once: true});
  document.body.append(dialog);
  dialog.showModal();
  const recovered = (/** @type {unknown} */ result) => {
    const {recovered:open = true, approval = null} = /** @type {{ recovered?: boolean, approval?: import('./approval-words.mjs').ApprovalNeeded | null }} */ (result ?? {});
    if (open) return 'Home recovered. This device can manage access and recovery.';
    const {title, detail} = waitingApprovalWords(approval);
    return `${title}. ${detail}`;
  };
  const stored = 'Your Home recovery method is ready.';
  try { methods ??= /** @type {RecoveryMethods} */ (await call('methods')); }
  catch { status.textContent = 'Account storage is unavailable. You can still use a saved code.'; }
  if (!dialog.open) return closed;
  accountInfo.textContent = methods?.hosted
    ? branded('Account recovery is on. Tendriller can restore full Home management and read the private content linked to recovery. To end that, choose “Only I hold the key” below: you get a new key, and Tendriller’s own keys go.')
    : opening && !methods?.accountStorage ? 'Enter the recovery code you saved. It opens Home on this device.'
    : !methods?.accountStorage ? 'Save a recovery code to open this Home on a new device.'
    : branded('Account recovery lets Tendriller restore full Home management and read the private content linked to recovery. Use a passkey or a saved code to keep the recovery key private.');
  if (opening) {
    if (methods?.hosted) buttons.append(button('Recover with my account', () => call('openHosted', inboxOnly), recovered));
    buttons.append(button('Use my saved code', () => call('open', readCode(), inboxOnly), recovered));
    details.open = !methods?.hosted && !methods?.passkey;
  } else {
    if (methods?.accountStorage && !methods.hosted) {
      const storeAccount = button('Store recovery with my account', () => save({hosted: true}), stored);
      details.append(el('p.ds-muted', branded('With the account, Tendriller also keeps keys to your Home and your private pages again.')), storeAccount);
    }
    // The service has seen this key: whoever takes it back gets a new one
    if (methods?.hosted) buttons.append(el('button.ds-btn.secondary', {type:'button', onclick:() => { replacing = true; dialog.close(); }}, 'Only I hold the key'));
    if (enabled) {
      buttons.append(el('button.ds-btn.secondary', {type:'button', onclick:() => { dialog.close(); void openHomeRecoveryDialog({...options, mode:'renew', methods}); }}, 'Make a new recovery code'));
      details.open = !methods?.hosted && !methods?.passkey;
      buttons.append(el('details', el('summary', 'Turn off Home recovery'),
        el('p', 'Your recovery methods will stop working. This rotates their Home keys and deletes any account and passkey copies.'),
        button('Disable all recovery methods', () => call('disable'), result =>
          /** @type {{ pendingRotations?: unknown[] } | null | undefined} */ (result)?.pendingRotations?.length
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
        return save({passkey:prf}, /** @type {RecoveryMethods} */ (methods).hosted ? {hosted:true} : readCode());
      }, opening ? recovered : stored),
      onError: (reason, error) => { status.textContent = /** @type {Error | undefined} */ (error)?.message || (reason === 'cancelled' ? 'Passkey request cancelled.' : 'This passkey could not unlock Home.'); },
    });
    buttons.append(passkey.element);
  }
  return closed;
}
