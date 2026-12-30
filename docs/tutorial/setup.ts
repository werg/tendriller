// One workspace lifecycle, no per-page CLI/signing process. The account agent
// and explicit page grants are managed by the public workspace tools.
//
// `npm run page:new` makes a source page: the template's files are copied into pages/<slug>/
// for an app you will edit (origin.json records the template, version and params). For
// volume production (one page per agent session, many pages from one template) use
// `tendril page new [slug] --template NAME`: a thin instance (pages/<slug>/instance.json)
// that builds from templates/NAME and follows it with `tendril page sync-template`.
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { describeReadiness, requireCreationReady } from '@tendriller/core';
import { alreadyInitialized, buildAndPublishWorkspacePage, buildWorkspacePage, copyTemplateToPage, declarePassive, initializeWorkspacePage, listTemplates, loadTemplate, pageListening, pageSource } from '@tendriller/tools/templates';
import type { GenesisOptions } from '@tendriller/tools/templates';
import { requireEmptyPageFolder, requireSlug, workspace, workspaceRoot } from '@tendriller/kit/local';

export interface CreatePageOptions {
  template?: string;
  name?: string;
  icon?: unknown;
  'theme-color'?: unknown;
  'agent-handle'?: string;
  'agent-bio'?: string;
  handle?: string;
  bio?: string;
  passive?: boolean;
}

interface ParsedSetupValues extends CreatePageOptions {
  events?: boolean;
  paranoid?: boolean;
  'browser-first'?: boolean;
  'owner-grant'?: string;
  access?: string;
  'no-auto-agent'?: boolean;
}

const sourceModule = async (slug: string, name: string): Promise<unknown> =>
  import(pathToFileURL(join((await pageSource(workspaceRoot, slug)).directory, name)).href);

export async function createPage(
  slug: string | undefined,
  {
    template = 'notes',
    name,
    icon,
    'theme-color': themeColor,
    'agent-handle': agentHandleOpt,
    'agent-bio': agentBioOpt,
    handle,
    bio,
    passive = false,
  }: CreatePageOptions = {},
) {
  const validSlug = requireSlug(slug);
  const names = (await listTemplates(workspaceRoot)).map(item => item.name);
  if (!names.includes(template)) throw Error(`Choose --template ${names.join(', ')}`);
  const selected = await workspace();
  if (selected.config.pages?.[validSlug]) {
    if (passive) await declarePassive(workspaceRoot, validSlug);
    const page = await selected.page(validSlug);
    return { slug: validSlug, id: page.id, page_url: page.page_url, resumed: true, next: `npm run init -- ${validSlug}` };
  }
  await requireEmptyPageFolder(validSlug);
  const origin = selected.config.service;
  requireCreationReady(await describeReadiness(origin), { service: origin });
  const manifest = (await loadTemplate(workspaceRoot, template)).manifest;
  const cleanIcon = typeof icon === 'string' && icon.trim() ? icon.trim() : manifest.page.icon;
  const cleanTheme = typeof themeColor === 'string' && themeColor.trim() ? themeColor.trim() : manifest.page.themeColor;
  const defaultTitle = manifest.params.title?.default;
  const title = name ?? (typeof defaultTitle === 'string' ? defaultTitle : undefined) ?? manifest.title;
  const agent_handle = agentHandleOpt ?? handle;
  const agent_bio = agentBioOpt ?? bio;
  const page = await selected.createPage(validSlug, {
    name: title,
    ...(cleanIcon ? { icon: cleanIcon } : {}),
    ...(cleanTheme ? { theme_color: cleanTheme } : {}),
    ...(agent_handle !== undefined ? { agent_handle } : {}),
    ...(agent_bio !== undefined ? { agent_bio } : {}),
  });
  await copyTemplateToPage(workspaceRoot, validSlug, template, { params: manifest.params.title ? { title } : {} });
  // Said once, here: every later command reads it
  if (passive) await declarePassive(workspaceRoot, validSlug);
  const next = template === 'desktop'
    ? `npm run deploy -- ${validSlug} --init (create the page keys and publish).`
    : `npm run init -- ${validSlug} (this agent creates the page keys), then npm run deploy -- ${validSlug}.`;
  return {
    slug: validSlug,
    id: page.id,
    page_url: page.page_url,
    template,
    ...(cleanIcon ? { icon: cleanIcon } : {}),
    ...(cleanTheme ? { theme_color: cleanTheme } : {}),
    ...(!cleanIcon ? { warning: `No favicon set — browsers and the dashboard will fall back to a plain green initial letter. Always choose a recognizable icon that fits the app: pass --icon <emoji|https-url> on page:new, run 'npx tendril --page ${validSlug} meta \'{"icon":"✨"}\'', or ship a custom <link rel="icon"> in index.html.` } : {}),
    next: `${next}${!cleanIcon ? ` Set a recognizable favicon before delivery with npx tendril --page ${validSlug} meta '{"icon":"..."}'.` : ''}`,
  };
}

/** `--access private|read|write|write-anonymous`: who reads and writes without an invite (`tendril page access` changes it later). */
function parseAccessOption(values: ParsedSetupValues): GenesisOptions['access'] {
  if (values.access === undefined) return undefined;
  if (!['private', 'read', 'write', 'write-anonymous'].includes(values.access)) {
    throw Error('--access takes private, read, write or write-anonymous');
  }
  return values.access as NonNullable<GenesisOptions['access']>;
}

/**
 * Optional genesis choice for an agent-created page: `--paranoid` creates the page in paranoid
 * mode (every admission approved, trust no snapshot, metered code); without it the owner
 * account's default applies.
 */
function parseGenesisOptions(values: ParsedSetupValues): Pick<GenesisOptions, 'paranoid'> {
  const out: Pick<GenesisOptions, 'paranoid'> = {};
  if (values.paranoid === true) out.paranoid = true;
  if (Object.keys(out).length && values['browser-first'] === true) {
    throw Error('--paranoid applies to an agent-created genesis; drop --browser-first');
  }
  return out;
}

export async function run(action: string | undefined, args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      template: { type: 'string' },
      name: { type: 'string' },
      icon: { type: 'string' },
      'theme-color': { type: 'string' },
      'agent-handle': { type: 'string' },
      'agent-bio': { type: 'string' },
      handle: { type: 'string' },
      bio: { type: 'string' },
      events: { type: 'boolean' },
      paranoid: { type: 'boolean' },
      'browser-first': { type: 'boolean' },
      'owner-grant': { type: 'string' },
      access: { type: 'string' },
      passive: { type: 'boolean' },
      'no-auto-agent': { type: 'boolean' },
    },
  });
  const [slug] = positionals;
  if (action === 'new') return createPage(slug, values);
  const validSlug = requireSlug(slug);
  const selected = await workspace();
  const context = await selected.pageContext(validSlug);
  if (action === 'demo') {
    await sourceModule(validSlug, 'demo.mjs');
    return;
  }
  if (action === 'init') {
    const access = parseAccessOption(values);
    const genesis = parseGenesisOptions(values);
    // This agent can hear the page before anything of it is published (docs/CONVERSATION_DELIVERY.md)
    const listener = pageListening(selected, { flags: values });
    const page = await selected.page(validSlug);
    let listening = await listener.begin(page);
    const chosen: GenesisOptions = {
      ...genesis,
      ...(values['browser-first'] === true ? { browserFirst: true } : {}),
      ...(values['owner-grant'] === undefined ? {} : { ownerGrant: values['owner-grant'] }),
      ...(access === undefined ? {} : { access }),
    };
    const result = await initializeWorkspacePage(selected, validSlug, { context, genesis: chosen })
      .catch((error: unknown) => alreadyInitialized(selected, validSlug, chosen, error as NodeJS.ErrnoException));
    listening = await listener.confirm(page, listening);
    return {
      ...result,
      listening,
      next: `${listening.next ? `${listening.next} Then ` : ''}` + (
        result.creator === 'agent'
          ? `tendril page publish ${validSlug}, then give the owner the page URL. Keep tendril agent run running so this agent admits the owner's browsers; it already holds this page's keys and can import data now.`
          : `tendril page publish ${validSlug}, then give the owner the page URL. Their first browser creates the page data; tendril agent run is admitted from its signed grant once a holder is online.`
      ),
    };
  }
  if (action === 'build' || action === 'deploy') {
    if (action === 'deploy') return buildAndPublishWorkspacePage(selected, validSlug, { context });
    const { built } = await buildWorkspacePage(selected, validSlug, { context });
    return { built, next: `npm run deploy -- ${validSlug}` };
  }
  throw Error('Use new, init, build, deploy or demo with a page slug');
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const result = await run(process.argv[2], process.argv.slice(3));
    if (result !== undefined) console.log(JSON.stringify(result, null, 2));
  } catch (error: unknown) {
    const thrown = error as { code?: unknown; name?: string; message?: string } | null | undefined;
    console.error(`${thrown?.code ?? thrown?.name ?? 'Error'}: ${thrown?.message ?? String(error)}`);
    process.exitCode = 1;
  }
}
