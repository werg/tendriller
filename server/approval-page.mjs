const pairing = /^#setup=[a-f0-9]{64}$/.test(location.hash) ? location.hash.slice(7) : '';
const button = document.querySelector('button');
const details = document.querySelector('#details');
async function post(path, body) {
  const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(pairing ? { Authorization: 'Bearer ' + pairing } : {}) }, body: JSON.stringify(body) });
  if (!res.ok) throw Error('Request refused. Check the approval origin, enrollment and branch, then open a fresh review.');
  return res.json();
}
function failed(error) {
  button.disabled = true;
  button.textContent = 'Approval stopped';
  details.textContent = error.message;
}
try {
  const body = !pairing && location.hash ? JSON.parse(decodeURIComponent(location.hash.slice(1))) : null;
  history.replaceState(null, '', '/');
  const { options, id, message, pageOrigin, product } = await post('/begin', body);
  details.textContent = body ? [
    ...(product ? ['Project  ' + product] : []), 'Log  ' + body.log, 'Repository  ' + body.topic, 'From  ' + body.from,
    'Commit  ' + body.source[0], 'Into  main', 'Current  ' + (body.target?.[0] ?? 'empty'),
    'Tree  ' + body.treeHash, 'Mode  ' + body.mode, 'Review  ' + message,
  ].join('\n') : pairing ? 'Create one passkey to confirm source changes for Tendriller, Chronolog and Chronolog OS.' : 'Create the owner passkey on this device. Enrollment requires a separate configuration step.';
  button.textContent = body ? 'Confirm merge with passkey' : 'Create passkey';
  button.disabled = false;
  button.onclick = async () => {
    button.disabled = true;
    try {
      const response = body
        ? await navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options) })
        : await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options) });
      const result = await post('/finish', { id, response: response.toJSON() });
      button.hidden = true;
      if (result.registered) {
        details.textContent = 'Owner confirmed. Return to Set up releases to save your recovery files.';
      } else if (!body) {
        details.textContent = 'Pin only this public credential in the private configuration. The server key is for Home.\n' + JSON.stringify(result);
      } else {
        window.opener?.postMessage({ type: 'tendril.merge', ...result }, pageOrigin);
        details.textContent = 'Passkey confirmed. Return to Home to check the merge result.';
      }
    } catch (error) { failed(error); }
  };
} catch (error) { failed(error); }
