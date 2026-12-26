export {};

interface ApprovalBeginBody {
  log: string;
  topic: string;
  from: string;
  source: readonly string[];
  target: readonly string[] | null;
  treeHash: string;
  mode: string;
}

interface ApprovalBeginResponse {
  options: Record<string, unknown>;
  id: string;
  message?: string;
  pageOrigin: string;
}

const button = document.querySelector('button') as HTMLButtonElement;
const details = document.querySelector('#details') as HTMLElement;

async function post<T = Record<string, unknown>>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw Error('Request refused. Check the approval origin, enrollment and branch, then open a fresh review.');
  return res.json() as Promise<T>;
}

function failed(error: unknown): void {
  button.disabled = true;
  button.textContent = 'Approval stopped';
  details.textContent = error instanceof Error ? error.message : String(error);
}

try {
  const body = (location.hash ? JSON.parse(decodeURIComponent(location.hash.slice(1))) : null) as ApprovalBeginBody | null;
  history.replaceState(null, '', '/');
  const { options, id, message, pageOrigin } = await post<ApprovalBeginResponse>('/begin', body);
  details.textContent = body ? [
    'Log  ' + body.log, 'Repository  ' + body.topic, 'From  ' + body.from,
    'Commit  ' + body.source[0], 'Into  main', 'Current  ' + (body.target?.[0] ?? 'empty'),
    'Tree  ' + body.treeHash, 'Mode  ' + body.mode, 'Review  ' + message,
  ].join('\n') : 'Create the owner passkey on this device. Enrollment requires a separate configuration step.';
  button.textContent = body ? 'Confirm merge with passkey' : 'Create passkey';
  button.disabled = false;
  button.onclick = async () => {
    button.disabled = true;
    try {
      const response = body
        ? await navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options as unknown as PublicKeyCredentialRequestOptionsJSON) })
        : await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options as unknown as PublicKeyCredentialCreationOptionsJSON) });
      const result = await post('/finish', { id, response: (response as PublicKeyCredential).toJSON() });
      button.hidden = true;
      if (!body) {
        details.textContent = 'Pin only this public credential in the private configuration. The server key is for Home.\n' + JSON.stringify(result);
      } else {
        window.opener?.postMessage({ type: 'tendril.merge', ...result }, pageOrigin);
        details.textContent = 'Passkey confirmed. Return to Home to check the merge result.';
      }
    } catch (error) { failed(error); }
  };
} catch (error) { failed(error); }
