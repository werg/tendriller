// `tendril share`: integrated collaborative browser companion (from @chronolog/browser).
// Loads a website in a real browser on this machine and streams live copies to a Chronolog room.
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Flags } from './args.ts';

const usageError = (message: string) => Object.assign(Error(message), { code: 'invalid_arguments', exit: 64 });

/** The public package in a checkout; the tools build ships the same module beside this file. */
async function loadCompanion(): Promise<typeof import('@chronolog/browser/companion-bundle')> {
  try {
    return await import('@chronolog/browser/companion-bundle');
  } catch (error) {
    if ((error as { code?: string } | null)?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    // Present beside the built CLI (`scripts/build-tools.mjs`); a checkout resolves the package above.
    return import(new URL('./shared-browser-companion.mjs', import.meta.url).href) as Promise<typeof import('@chronolog/browser/companion-bundle')>;
  }
}

/** Parse and validate `tendril share` arguments without launching a browser. */
export async function parseShareOptions(args: string[], flags: Flags) {
  const mod = await loadCompanion();
  const first = args[0];
  if (!first) throw usageError('Usage: tendril share <url> | tendril share open <tendril://share?...> | tendril share install-handler');
  if (first === 'install-handler') return { mode: 'install-handler' as const, dryRun: Boolean(flags['dry-run']) };

  let url: string;
  let port = flags.port === undefined ? 4174 : Number(flags.port);
  let loginOrigins = new Map<string, 'read-only' | 'interactive'>();
  let profile = typeof flags.profile === 'string' ? flags.profile : undefined;
  let cdp = typeof flags.cdp === 'string' ? flags.cdp : undefined;

  if (first === 'open') {
    const rawUri = args[1];
    if (!rawUri) throw usageError('Usage: tendril share open <tendril://share?...>');
    const uri = mod.parseShareUri(rawUri);
    url = uri.url;
    port = flags.port === undefined ? uri.port : Number(flags.port);
    loginOrigins = uri.loginOrigins;
    if (!cdp && !profile) {
      if (uri.cdp) cdp = 'auto';
      else if (uri.profile) profile = 'own';
    }
  } else {
    url = /^[a-z][a-z0-9+.-]*:\/\//i.test(first) ? first : `https://${first}`;
  }

  if (!Number.isInteger(port) || port < 0 || port > 65535) throw usageError('--port must be a number from 0 to 65535');

  const guard = new mod.NetworkGuard({ allowPrivate: Boolean(flags['allow-private-net']) });
  try {
    guard.checkUrl(url);
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    throw usageError(code === 'CB_BLOCKED_DESTINATION'
      ? `${url} is on a private network. Add --allow-private-net to share it.`
      : `${url} is not a web address`);
  }

  for (const item of String(flags['allow-creds'] ?? '').split(',').filter(Boolean)) {
    const [raw = '', mode = 'interactive'] = item.trim().split('=');
    const at = raw && URL.canParse(raw) ? new URL(raw) : null;
    if (!at || !/^https?:$/.test(at.protocol)) throw usageError(`--allow-creds: "${raw}" is not a site address such as https://example.com`);
    if (mode !== 'read-only' && mode !== 'interactive') throw usageError('--allow-creds: the mode is read-only or interactive');
    loginOrigins.set(at.origin, mode);
  }

  const rawBrowser = typeof flags.browser === 'string' ? flags.browser : undefined;
  type SharedBrowserName = (typeof mod.BROWSERS)[number];
  const isSharedBrowser = (value: string): value is SharedBrowserName => (mod.BROWSERS as readonly string[]).includes(value);
  if (rawBrowser && !isSharedBrowser(rawBrowser)) {
    throw usageError(`--browser must be one of ${mod.BROWSERS.join(', ')}`);
  }
  const browserName: SharedBrowserName | undefined = rawBrowser && isSharedBrowser(rawBrowser) ? rawBrowser : undefined;
  if (cdp && (browserName || profile || flags.headless)) {
    throw usageError('--cdp uses the Chrome that is running. Leave out --browser, --profile and --headless');
  }
  const lends = Boolean(profile || cdp);
  if (loginOrigins.size && !lends) throw usageError('--allow-creds needs --profile or --cdp, the browser you are signed in with');
  if (lends && !loginOrigins.size) throw usageError('Name the sites whose sign-in may be used with --allow-creds');
  if (flags.readable && flags.fast) throw usageError('Use either --readable or --fast');

  return {
    mode: 'share' as const,
    url,
    port,
    guard,
    loginOrigins,
    browser: {
      name: browserName,
      profile,
      cdp,
      headless: Boolean(flags.headless),
      playwrightPath: typeof flags['playwright-path'] === 'string' ? flags['playwright-path'] : undefined,
    },
    ask: !flags['no-write-approval'],
    readable: Boolean(flags.readable),
    keepIn: join(homedir(), '.chronolog-browser/kept.json'),
  };
}

/** Run `tendril share ...`. */
export async function shareCommand(args: string[], flags: Flags, { signal }: { signal?: AbortSignal } = {}) {
  const mod = await loadCompanion();
  const parsed = await parseShareOptions(args, flags);
  if (parsed.mode === 'install-handler') {
    const binPath = process.execPath.endsWith('tendril') || process.execPath.endsWith('tendril.exe')
      ? process.execPath
      : (process.argv[1] || 'tendril');
    const spec = parsed.dryRun
      ? mod.handlerInstallSpec(process.platform, binPath)
      : mod.installProtocolHandler(binPath);
    if (!flags.json) console.error(spec.instructions);
    return { ok: true, dryRun: parsed.dryRun, ...spec };
  }

  const shared = await mod.share({
    url: parsed.url,
    port: parsed.port,
    guard: parsed.guard,
    loginOrigins: parsed.loginOrigins,
    browser: parsed.browser,
    ask: parsed.ask,
    readable: parsed.readable,
    keepIn: parsed.keepIn,
  });

  const formattedCode = `${shared.code.slice(0, 4)} ${shared.code.slice(4)}`;
  if (flags.json) {
    process.stdout.write(JSON.stringify({
      ok: true,
      url: parsed.url,
      browser: shared.browser,
      code: shared.code,
      formattedCode,
      port: shared.port,
    }) + '\n');
  } else {
    console.error(`\nReady — loading ${parsed.url} in ${shared.browser} on this computer.${parsed.browser.profile && !parsed.browser.headless ? '\nSign in in the browser window that opened (nobody else sees that window).' : ''}\n`);
    console.error(`  Pairing code:  ${formattedCode}${shared.port === 4174 ? '' : `   (Port: ${shared.port})`}`);
    console.error('\nSwitch back to your call or Chronolog Desktop — it will detect this companion automatically.\nEnter the code above to begin. Press Ctrl+C anytime to stop sharing.\n');
  }

  shared.on('status', (message: string) => {
    if (flags.json) process.stderr.write(JSON.stringify({ status: message }) + '\n');
    else console.error(message);
  });

  await new Promise<undefined>(resolve => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      signal?.removeEventListener('abort', finish);
      resolve(undefined);
    };
    shared.once('stopped', finish);
    if (signal?.aborted) finish();
    else signal?.addEventListener('abort', finish, { once: true });
  });

  await shared.close();
  return undefined;
}
