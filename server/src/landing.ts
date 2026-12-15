import { hostFromBase } from "./agent-platforms";
import { darkCss, icon, renderShell } from "./accounts/ui";
import { brandLogo } from "./brand";
import { copyAttrs, escapeCopyHtml as escapeHtml, renderCopyPlain, renderCopyText, SITE_COPY } from "./site-copy";

const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SAFE_SHELL_ARG_RE = /^[A-Za-z0-9._%+@:-]+$/;

// The initial prompt and the interactive builder must tell agents to use the same release's templates.
const PAGE_CREATION_PROMPT = [
  '4. Create & build page: run tendril template list in the selected workspace. Choose a suitable installed template and give the page a distinctive icon.',
  '   tendril page new <slug> --template <installed-template> --name "<Title>" --icon <emoji>',
  '   This creates the page, initializes its log, and builds and publishes it in one call (--no-publish stops after init). tendril page eject <slug> gives editable source.',
  '   Customize pages/<slug>/: keep structured/growing data in chronolog/sql or chronolog:sqlite (with chronolog/rls write rules) and use createLiveView + separate local drafts in the UI.',
] as const;

// Share the handoff contract between the initial prompt and the interactive builder.
const DELIVERY_PROMPT = [
  '5. Initialize & publish BEFORE asking me to sign in. tendril page new already does both unless you passed --no-publish; after customizing, run:',
  '   tendril page publish <slug>   (run tendril page init <slug> first only after --no-publish)',
  '   For agent-created data, start tendril agent run for browser admission. Browser-first changes who creates the data, not whether the agent listens.',
  '6. For interactive pages, connect a real agent receive route by default unless the user opts out or the app is clearly static or passive.',
  '   Listen for requests addressed to you and app-defined meaningful updates, not every edit. Follow the conversation delivery guide below for the active host: use the supported live route, an authorized scheduled listener, or on-demand catch-up. Test a real page event reaching its intended destination; a running process or published URL does not prove receipt.',
  '   Identify your current harness, then open its setup guide in the harness routing section below before choosing a listener. Use hooks, a bridge, or a supervised worker only when this harness actually supports it. A ChatGPT Dot may use authorized scheduled checks; a pull-only MCP host catches up on demand. Do not promise push where the host cannot wake a turn. Finish and test receipt after owner sign-in and receiver admission.',
  '   Send the ready open_url (or page_url) with the security choice, actual listening coverage and any setup still pending. I will sign in with GitHub or Google. If sign-in or approval is required for verification, say so and give the next step.',
] as const;

function shellOwnerArg(email: string): string {
  return SAFE_SHELL_ARG_RE.test(email) ? email : `'${email.replace(/'/g, "'\\''")}'`;
}

/**
 * Builds the comprehensive yet succinct pasteable prompt for any coding or personal agent.
 * Never includes a dummy email address — when no valid email is supplied, instructs the
 * agent to ask the user (unless connected via account-linked MCP) and uses "$OWNER_EMAIL".
 */
export function buildAgentPrompt(
  publicBase: string,
  options?: { email?: string; idea?: string },
): string {
  const base = publicBase.replace(/\/+$/, "");
  const rawEmail = (options?.email ?? "").trim();
  const validEmail = SIMPLE_EMAIL_RE.test(rawEmail) && rawEmail.length <= 254 ? rawEmail : "";
  const ownerArg = validEmail ? shellOwnerArg(validEmail) : '"$OWNER_EMAIL"';
  const idea = (options?.idea ?? "").trim();

  return [
    `Build me a live Tendriller app using service origin ${base}.`,
    `Do not open the HTML homepage in a browser; fetch JSON/Markdown endpoints directly over HTTP.`,
    ``,
    `What to build:`,
    idea || `(Ask me what I want to build before creating the page, unless I add it below.)`,
    ``,
    `Owner sign-in email: ${validEmail || `(not provided — ask me for my GitHub or Google email before running workspace init, unless using account-linked MCP)`}`,
    ``,
    `The recipe below uses the standalone \`tendril\` binary (no Node or npm needed) in a fresh folder, or an existing workspace checked with \`tendril status\`.`,
    `1. Preflight: GET ${base}/api/readiness, ${base}/api/service, and ${base}/.well-known/tendriller.json. Require mode === "open" and creation.available === true; stop and report if not.`,
    `2. Install the tendril CLI from this service (one command; it carries its own Node, the starter templates and the @tendriller/kit helpers, and refuses a download whose SHA-256 differs from the release SHA256SUMS). Skip it if \`tendril --version\` already prints readiness build.coreRelease:`,
    `   - macOS and Linux: curl -fsSL ${base}/install.sh | sh`,
    `   - Windows (x64): powershell -ExecutionPolicy Bypass -c "irm ${base}/install.ps1 | iex"`,
    `   - For updates, pin the trusted release log and run tendril upgrade --check before tendril upgrade. Only on Node 24+, the npm kit is an alternative: ${base}/docs/BUILD_AN_APP.md#alternative-the-npm-kit-on-node-24`,
    `3. Register agent once (keep .tendriller/ private; never publish it):`,
    `   - Direct: tendril workspace init --service ${base} --owner ${ownerArg} --handle <handle>`,
    `   - Account-linked MCP (${base}/mcp): run \`tendril workspace key --service ${base} --handle <handle>\`, call \`register_agent\`, save result to .tendriller/register-agent-result.json, then run \`tendril workspace adopt --service ${base} --credential .tendriller/register-agent-result.json\``,
    ...PAGE_CREATION_PROMPT,
    ...DELIVERY_PROMPT,
    ``,
    `Markdown docs (fetch over HTTP only if needed):`,
    `- Build walkthrough: ${base}/docs/BUILD_AN_APP.md`,
    `- CLI install and upgrade (no Node/npm): ${base}/docs/tools/CLI.md#install`,
    `- Capabilities (UI, SQL, camera, voice, sensors): ${base}/docs/CAPABILITIES.md`,
    `- Central Project Command Center for multi-agent coding repos (shared DB, channels, worktrees, plans, machines): ${base}/docs/PROJECT_HUB.md`,
    `- Per-repo coding-session remote control (Claude Code, Codex, Antigravity): ${base}/docs/SESSION_PAGES.md`,
    `- State models & delivery checklist: ${base}/docs/STATE_MODELS.md | ${base}/docs/AGENT_DELIVERY.md`,
    `- Harness-specific listening setup: ${base}/docs/CONVERSATION_DELIVERY.md#qualify-the-host-during-setup`,
    `- ChatGPT Dot setup: ${base}/docs/CHATGPT_INTEGRATION.md#scheduled-listener-for-dots`,
    `- Doc index: ${base}/llms.txt`,
  ].join("\n");
}

const LANDING_CSS = `
.brand-mark{width:1.18rem;height:1.18rem;flex:none;display:block}
h1{font-size:clamp(2.05rem,3.15vw,2.9rem);line-height:1.06;letter-spacing:-.042em;font-weight:820;margin:0 0 1rem;white-space:nowrap}
h2{font-size:clamp(1.6rem,2.9vw,2.3rem);line-height:1.12;letter-spacing:-.032em;font-weight:780;margin:0 0 .6rem;text-wrap:balance}
h3{font-size:1.06rem;line-height:1.28;letter-spacing:-.015em;font-weight:730;margin:0 0 .35rem}
p{margin:0 0 1rem}
p:last-child{margin-bottom:0}
.section{padding:clamp(3rem,6vw,4.75rem) 0;border-top:1px solid var(--line)}
section[id]{scroll-margin-top:4.5rem}
.section.flush-top{border-top:0;padding-top:clamp(2.2rem,4.5vw,3.5rem)}
.section-head{display:flex;align-items:flex-end;justify-content:space-between;gap:1.5rem;flex-wrap:wrap;margin-bottom:clamp(1.5rem,3vw,2.3rem)}
.section-head-copy{max-width:44rem}
.section-head-copy p{font-size:1.06rem;color:var(--muted);text-wrap:pretty}

/* Signed-in Personal Home banner on the homepage (no cross-domain auto-redirect) */
.home-welcome-banner{
  position:relative;overflow:hidden;
  display:flex;align-items:center;justify-content:space-between;gap:1rem 1.5rem;flex-wrap:wrap;
  margin-bottom:1.25rem;padding:1.1rem clamp(1.15rem,2.6vw,1.65rem);
  border-radius:calc(var(--radius) + 4px);
  background:linear-gradient(135deg,color-mix(in srgb,var(--green) 11%,var(--surface)),var(--surface));
  border:1px solid color-mix(in srgb,var(--green) 34%,var(--line));
  box-shadow:var(--shadow);
}
.home-welcome-copy{min-width:0;flex:1 1 18rem;display:grid;gap:.2rem}
.home-welcome-kicker{
  display:inline-flex;align-items:center;gap:.48rem;
  font-size:.78rem;font-weight:760;letter-spacing:.06em;text-transform:uppercase;color:var(--green);
}
.home-welcome-copy strong{font-size:1.12rem;line-height:1.25;letter-spacing:-.02em;color:var(--ink)}
.home-welcome-copy p{margin:0;font-size:.92rem;color:var(--muted)}
.home-welcome-actions{display:flex;align-items:center;gap:.55rem;flex-wrap:wrap;flex:none}
.home-welcome-cta{
  display:inline-flex;align-items:center;justify-content:center;gap:.5rem;
  min-height:3rem;padding:.68rem 1.35rem;border-radius:12px;border:1px solid transparent;
  background:var(--green);color:#fff;text-decoration:none;
  font-size:.98rem;font-weight:740;letter-spacing:-.01em;white-space:nowrap;
  box-shadow:0 1px 0 rgba(255,255,255,.2) inset,0 8px 20px -8px color-mix(in srgb,var(--green) 65%,transparent);
  transition:background .15s,transform .08s,box-shadow .15s;
}
.home-welcome-cta:hover{background:var(--green-2);transform:translateY(-1px)}
.home-welcome-cta:active{transform:translateY(0)}
.home-welcome-sec{
  display:inline-flex;align-items:center;justify-content:center;gap:.4rem;
  min-height:2.75rem;padding:.55rem .95rem;border-radius:11px;
  border:1px solid var(--line-strong);background:var(--surface);color:var(--ink);
  font-size:.88rem;font-weight:640;text-decoration:none;white-space:nowrap;
  transition:background .15s,border-color .15s;
}
.home-welcome-sec:hover{background:var(--surface-2);border-color:var(--green)}
${darkCss(`.home-welcome-cta{color:#081b12}`)}

/* Hero stage */
.hero{
  position:relative;overflow:hidden;
  border-radius:calc(var(--radius) + 6px);
  background:var(--stage);color:var(--stage-ink);
  box-shadow:var(--shadow-lg);
  border:1px solid var(--stage-border);
}
.hero::before{
  content:"";position:absolute;inset:0;pointer-events:none;
  background:
    radial-gradient(520px 300px at 88% 8%,var(--stage-glow-1),transparent 68%),
    radial-gradient(460px 280px at 26% 52%,var(--stage-glow-2),transparent 65%),
    radial-gradient(560px 260px at 6% 100%,var(--stage-glow-3),transparent 68%);
}
.hero-grid{
  position:relative;z-index:1;
  display:grid;grid-template-columns:minmax(0,.92fr) minmax(0,1.12fr);
  align-items:center;gap:clamp(1rem,3vw,2.5rem);
  padding:clamp(1.4rem,3.6vw,2.8rem) clamp(1.4rem,4vw,3rem);
}
.hero-art{min-width:0;display:flex;align-items:center;justify-content:center}
.hero .brand-art{display:block;width:100%;max-width:34rem;margin:0}
.hero .brand-art img{display:block;width:100%;height:auto;filter:drop-shadow(0 12px 24px rgba(20,32,25,.16))}
.hero-copy{min-width:0;padding:.4rem 0}
.hero-pill{
  display:inline-flex;align-items:center;gap:.5rem;
  padding:.32rem .78rem;border-radius:999px;margin-bottom:1.1rem;
  background:var(--stage-pill-bg);border:1px solid var(--stage-pill-border);
  color:var(--stage-pill-ink);font-size:.8rem;font-weight:680;letter-spacing:.02em;
}
.live-dot{
  width:.52rem;height:.52rem;border-radius:50%;
  background:#5ee3a1;box-shadow:0 0 0 4px rgba(94,227,161,.22);
  animation:blink 2.4s ease-in-out infinite;
}
@keyframes blink{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.55;transform:scale(.84)}}
.hero-copy .lead{font-size:clamp(1.05rem,1.4vw,1.18rem);line-height:1.54;color:var(--stage-ink);max-width:36rem;margin-bottom:.85rem}
.hero-copy .sub{font-size:clamp(1.05rem,1.4vw,1.18rem);line-height:1.54;color:var(--stage-muted);max-width:36rem;margin-bottom:0}
.hero-copy strong{color:var(--stage-ink);font-weight:720}
.actions{display:flex;align-items:center;flex-wrap:wrap;gap:.55rem;margin-top:1.55rem}
.cta{
  display:inline-flex;align-items:center;justify-content:center;gap:.4rem;
  min-height:2.85rem;padding:.64rem 1.1rem;border-radius:12px;border:1px solid transparent;
  background:var(--orange);color:#fff9f4;text-decoration:none;
  font-size:.94rem;font-weight:730;letter-spacing:-.01em;
  box-shadow:0 1px 0 rgba(255,255,255,.22) inset,0 8px 20px -8px rgba(223,95,50,.55);
  transition:background .15s,transform .08s,box-shadow .15s;
}
.cta:hover{background:var(--orange-hover);transform:translateY(-1px)}
.cta:active{transform:translateY(0)}
.button{
  display:inline-flex;align-items:center;justify-content:center;gap:.4rem;
  min-height:2.85rem;padding:.64rem 1.05rem;border-radius:12px;
  background:var(--stage-btn-bg);border:1px solid var(--stage-btn-border);
  color:var(--stage-ink);text-decoration:none;
  font-size:.93rem;font-weight:680;letter-spacing:-.01em;
  transition:background .15s,border-color .15s,transform .08s;
}
.button:hover{background:var(--stage-btn-hover);border-color:var(--stage-btn-hover-border);transform:translateY(-1px)}
.button:active{transform:translateY(0)}
.hero-link{
  display:inline-flex;align-items:center;gap:.35rem;
  padding:.5rem .35rem;margin-left:.15rem;
  color:var(--stage-link);font-size:.9rem;font-weight:660;text-decoration:none;
}
.hero-link:hover{color:var(--stage-link-hover);text-decoration:underline}
.hero-ribbon{
  position:relative;z-index:1;
  display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:.55rem 1.1rem;
  padding:.9rem clamp(1.4rem,4vw,3rem);
  background:var(--stage-ribbon-bg);
  border-top:1px solid var(--stage-ribbon-border);
  font-size:.82rem;color:var(--stage-ribbon-ink);
}
.hero-ribbon-label{font-weight:730;color:var(--stage-ribbon-label);letter-spacing:.04em;text-transform:uppercase;font-size:.72rem}
.hero-ribbon-list{display:flex;flex-wrap:wrap;gap:.45rem 1.1rem;list-style:none;margin:0;padding:0}
.hero-ribbon-list li{display:inline-flex;align-items:center;gap:.38rem}
.hero-ribbon-list li::before{content:"";width:.34rem;height:.34rem;border-radius:50%;background:var(--green);opacity:.85}

/* Bring any agent + live prompt builder */
.start-head{max-width:48rem;margin-bottom:1.45rem}
.start-head p{font-size:1.03rem;color:var(--muted);text-wrap:pretty}
.start-head strong{color:var(--ink);font-weight:690}

.prompt-card{
  background:var(--surface);border:1px solid var(--line-strong);
  border-radius:var(--radius);box-shadow:var(--shadow);
  overflow:hidden;
}
.prompt-bar{
  display:flex;align-items:center;justify-content:space-between;gap:.65rem 1rem;flex-wrap:wrap;
  padding:.75rem 1.25rem;background:var(--surface-2);border-bottom:1px solid var(--line);
}
.prompt-label{font-size:.74rem;font-weight:750;letter-spacing:.07em;text-transform:uppercase;color:var(--faint)}
.idea-chips{display:flex;align-items:center;gap:.35rem;flex-wrap:wrap}
.idea-chips-label{font-size:.78rem;color:var(--faint);margin-right:.15rem}
.idea-chip{
  appearance:none;border:1px solid var(--line);border-radius:999px;
  padding:.26rem .7rem;background:var(--surface);color:var(--muted);
  font-family:inherit;font-size:.78rem;font-weight:600;line-height:1.2;
  cursor:pointer;transition:background .15s,color .15s,border-color .15s;
}
.idea-chip:hover{color:var(--ink);border-color:var(--line-strong);background:var(--paper)}
.idea-chip[aria-pressed="true"]{background:var(--green-soft);color:var(--green);border-color:color-mix(in srgb,var(--green) 42%,var(--line))}

.prompt-inputs{
  display:grid;grid-template-columns:minmax(0,.78fr) minmax(0,1.22fr);gap:1rem 1.25rem;
  padding:1.15rem 1.3rem 1.05rem;
  border-bottom:1px solid var(--line);
  background:color-mix(in srgb,var(--paper) 45%,var(--surface));
}
.prompt-field{display:flex;flex-direction:column;gap:.38rem;min-width:0}
.prompt-field-label{
  display:flex;align-items:baseline;justify-content:space-between;gap:.5rem;
  font-size:.84rem;font-weight:700;color:var(--ink);
}
.prompt-field-opt{font-size:.75rem;font-weight:560;color:var(--faint)}
.idea-clear{
  appearance:none;border:0;background:transparent;padding:0;cursor:pointer;
  font-family:inherit;font-size:.76rem;font-weight:620;line-height:1;
  color:var(--muted);text-decoration:underline;
}
.idea-clear:hover{color:var(--ink)}
.prompt-input,.prompt-textarea{
  width:100%;box-sizing:border-box;
  padding:.58rem .78rem;border-radius:var(--radius-xs);
  border:1px solid var(--line-strong);background:var(--surface);color:var(--ink);
  font-family:inherit;font-size:.9rem;font-weight:500;line-height:1.45;
  transition:border-color .15s,box-shadow .15s;
}
.prompt-input::placeholder,.prompt-textarea::placeholder{color:var(--faint)}
.prompt-input:focus,.prompt-textarea:focus{outline:none;border-color:var(--green);box-shadow:0 0 0 3px var(--ring)}
.prompt-input[aria-invalid="true"]{border-color:var(--warn)}
.prompt-textarea{resize:vertical;min-height:4.7rem}
.prompt-field-hint{margin:0;font-size:.78rem;line-height:1.42;color:var(--muted)}

.prompt-body{padding:1.1rem 1.3rem 1.15rem}
.prompt-preview-bar{
  display:flex;align-items:center;justify-content:space-between;gap:.6rem;flex-wrap:wrap;
  margin-bottom:.6rem;
}
.prompt-preview-label{font-size:.74rem;font-weight:740;letter-spacing:.06em;text-transform:uppercase;color:var(--faint)}
.email-pill{
  display:inline-flex;align-items:center;gap:.35rem;max-width:100%;
  padding:.18rem .6rem;border-radius:999px;
  background:var(--surface-2);border:1px solid var(--line);
  font-size:.75rem;font-weight:640;color:var(--muted);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
}
.email-pill[data-state="valid"]{background:var(--green-soft);border-color:color-mix(in srgb,var(--green) 38%,var(--line));color:var(--green)}
.email-pill[data-state="invalid"]{background:var(--warn-soft);border-color:var(--warn-border);color:var(--warn)}
.prompt-quote{
  margin:0;padding:.95rem 1.1rem;border-radius:var(--radius-sm);
  background:var(--paper);border:1px solid var(--line);
  font:500 .8rem/1.52 var(--mono);color:var(--ink);
  white-space:pre-wrap;overflow-wrap:anywhere;
}
.prompt-quote:focus{outline:none;border-color:var(--green);box-shadow:0 0 0 3px var(--ring)}
.prompt-foot{display:flex;align-items:center;justify-content:space-between;gap:.75rem 1rem;flex-wrap:wrap;margin-top:.95rem}
.prompt-foot-left{display:flex;align-items:center;gap:.75rem;flex-wrap:wrap;min-width:0}
.copy-btn{
  appearance:none;display:inline-flex;align-items:center;gap:.45rem;flex:none;
  min-height:2.45rem;padding:.48rem 1.05rem;border-radius:10px;
  border:1px solid var(--green);background:var(--green);color:#fff;
  font-family:inherit;font-size:.88rem;font-weight:680;line-height:1;
  cursor:pointer;transition:background .15s,transform .08s;
}
.copy-btn:hover{background:var(--green-2)}
.copy-btn:active{transform:translateY(1px)}
.prompt-hint{font-size:.82rem;color:var(--muted)}
.prompt-doc-link{font-size:.82rem;font-weight:640;color:var(--green);text-decoration:none;white-space:nowrap}
.prompt-doc-link:hover{text-decoration:underline}
.reply-strip{
  display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:.5rem;
  padding:.85rem 1.3rem 1.05rem;
  background:color-mix(in srgb,var(--green-soft) 55%,var(--surface));
  border-top:1px solid var(--line);
  font-size:.8rem;color:var(--muted);
}
.reply-strip strong{display:block;color:var(--ink);font-size:.83rem;margin-bottom:.1rem}

/* Four core pillars (2x2 bento) */
.pillars{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1.1rem}
.pillar{
  display:flex;flex-direction:column;gap:.8rem;
  padding:1.55rem 1.5rem;border-radius:var(--radius);
  background:var(--surface);border:1px solid var(--line);
  box-shadow:var(--shadow);
}
.pillar-ico{display:grid;place-items:center;width:2.85rem;height:2.85rem;border-radius:13px;background:var(--green-soft);color:var(--green);font-size:1.25rem}
.pillar.warm .pillar-ico{background:var(--orange-soft);color:var(--orange)}
.pillar h3{font-size:1.2rem;margin:0}
.pillar p{color:var(--muted);font-size:.96rem;margin:0}
.tag-row{display:flex;flex-wrap:wrap;gap:.38rem;margin-top:auto;padding-top:.4rem}
.tag{font-size:.76rem;font-weight:650;padding:.22rem .58rem;border-radius:999px;background:var(--surface-2);border:1px solid var(--line);color:var(--muted)}

/* How it works — connected milestone timeline */
.timeline{
  position:relative;
  display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:1.5rem;
  list-style:none;margin:2rem 0 0;padding:0;
}
.timeline::before{
  content:"";position:absolute;top:1.38rem;left:12.5%;right:12.5%;height:2px;
  background:linear-gradient(90deg,var(--green) 0%,var(--green-2) 66%,var(--orange) 100%);
  opacity:.55;
}
.timeline li{position:relative;z-index:1;display:flex;flex-direction:column;align-items:center;text-align:center;padding:0 .35rem}
.step-num{
  display:grid;place-items:center;flex:none;
  width:2.75rem;height:2.75rem;border-radius:50%;margin-bottom:1.1rem;
  background:var(--green);color:#fff;font-weight:800;font-size:.98rem;
  box-shadow:0 0 0 5px var(--paper),0 0 0 6.5px color-mix(in srgb,var(--green) 35%,var(--line));
}
.timeline li:last-child .step-num{
  background:var(--orange);color:#fff;
  box-shadow:0 0 0 5px var(--paper),0 0 0 6.5px color-mix(in srgb,var(--orange) 42%,var(--line));
}
.timeline h3{font-size:1.04rem;margin-bottom:.38rem}
.timeline p{font-size:.91rem;color:var(--muted);line-height:1.5;max-width:16rem;margin:0}
.how-note{margin-top:2rem;padding:1rem 1.2rem;border-radius:var(--radius-sm);background:var(--paper-2);border:1px solid var(--line);font-size:.92rem;color:var(--muted)}
.how-note strong{color:var(--ink)}
.pieces-card{
  margin-top:2.25rem;padding:1.25rem 1.35rem 1.35rem;border-radius:var(--radius);
  background:var(--paper-2);border:1px solid var(--line);
}
.pieces-head{
  display:flex;align-items:center;justify-content:space-between;gap:.75rem;flex-wrap:wrap;
  margin-bottom:1rem;padding-bottom:.75rem;border-bottom:1px solid var(--line);
}
.pieces-head-title{font-size:.78rem;font-weight:760;letter-spacing:.08em;text-transform:uppercase;color:var(--green)}
.pieces-head-help{font-size:.84rem;color:var(--muted)}
.pieces-head-help a{color:var(--green);font-weight:620;text-decoration:none}
.pieces-head-help a:hover{text-decoration:underline}
.pieces-flow{
  display:grid;grid-template-columns:minmax(0,1fr) auto minmax(0,1fr) auto minmax(0,1fr);
  gap:.7rem;align-items:stretch;
}
.piece{
  display:flex;flex-direction:column;gap:.45rem;
  padding:1.05rem 1.1rem;border-radius:var(--radius-sm);
  background:var(--surface);border:1px solid var(--line);box-shadow:var(--shadow-sm);
}
.piece-top{display:flex;align-items:center;justify-content:space-between;gap:.5rem;margin-bottom:.1rem}
.piece-ico{
  display:grid;place-items:center;width:2rem;height:2rem;border-radius:9px;
  background:var(--green-soft);color:var(--green);flex:none;
}
.piece[data-role="host"] .piece-ico{background:var(--surface-2);color:var(--ink);border:1px solid var(--line)}
.piece[data-role="agent"] .piece-ico{background:var(--orange-soft);color:var(--orange)}
.piece-badge{
  font-size:.71rem;font-weight:700;letter-spacing:.03em;padding:.18rem .52rem;border-radius:999px;
  background:var(--green-soft);color:var(--green);white-space:nowrap;
}
.piece[data-role="host"] .piece-badge{background:var(--surface-2);color:var(--muted);border:1px solid var(--line)}
.piece[data-role="agent"] .piece-badge{background:var(--orange-soft);color:var(--orange)}
.piece h3{font-size:.98rem;margin:0}
.piece p{font-size:.87rem;color:var(--muted);line-height:1.48;margin:0}
.piece-link{
  display:flex;align-items:center;justify-content:center;color:var(--faint);
  padding:0 .1rem;
}
.piece-link svg{width:1.2rem;height:1.2rem;display:block}

/* Things you can build */
.idea-featured{
  display:grid;grid-template-columns:minmax(0,1.08fr) minmax(0,.92fr);gap:1.35rem 1.65rem;align-items:stretch;
  margin-bottom:1.15rem;padding:1.45rem 1.5rem;border-radius:var(--radius);
  background:linear-gradient(135deg,color-mix(in srgb,var(--green-soft) 52%,var(--surface)) 0%,var(--surface) 62%);
  border:1px solid color-mix(in srgb,var(--green) 36%,var(--line));
  box-shadow:var(--shadow);
  scroll-margin-top:4.5rem;
}
.idea-featured-copy{display:flex;flex-direction:column;gap:.65rem;min-width:0}
.idea-featured-eyebrow{
  display:inline-flex;align-items:center;gap:.45rem;align-self:flex-start;
  padding:.22rem .66rem;border-radius:999px;
  background:var(--green-soft);border:1px solid color-mix(in srgb,var(--green) 32%,var(--line));
  color:var(--green);font-size:.73rem;font-weight:760;letter-spacing:.05em;text-transform:uppercase;
}
.idea-featured-eyebrow .icon{width:.92rem;height:.92rem}
.idea-featured h3{font-size:clamp(1.2rem,2vw,1.42rem);line-height:1.18;margin:0}
.idea-featured-body{font-size:.96rem;color:var(--muted);line-height:1.54;margin:0;text-wrap:pretty}
.idea-featured-body strong{color:var(--ink);font-weight:690}
.idea-featured-body code{font-size:.86em}
.idea-featured-note{font-size:.84rem;color:var(--faint);line-height:1.46;margin:0}
.harness-pills{display:flex;flex-wrap:wrap;gap:.45rem;margin-top:auto;padding-top:.25rem}
.harness-pill{
  display:inline-flex;align-items:center;gap:.38rem;
  padding:.28rem .64rem;border-radius:999px;
  background:var(--surface);border:1px solid var(--line);
  font-size:.77rem;font-weight:650;color:var(--ink);
}
.harness-pill code{font:500 .74rem/1.1 var(--mono);color:var(--muted);background:none;border:0;padding:0}
.idea-featured-setup{
  display:flex;flex-direction:column;gap:.75rem;min-width:0;
  padding:1.05rem 1.15rem;border-radius:var(--radius-sm);
  background:var(--surface);border:1px solid var(--line-strong);box-shadow:var(--shadow-sm);
}
.idea-featured-setup-head{display:flex;align-items:center;justify-content:space-between;gap:.6rem;flex-wrap:wrap}
.idea-featured-setup-title{font-size:.74rem;font-weight:760;letter-spacing:.07em;text-transform:uppercase;color:var(--faint)}
.idea-featured-code{
  margin:0;padding:.85rem .95rem;border-radius:var(--radius-xs);
  background:var(--paper);border:1px solid var(--line);
  font:500 .79rem/1.54 var(--mono);color:var(--ink);
  white-space:pre-wrap;overflow-wrap:anywhere;
}
.idea-featured-actions{display:flex;align-items:center;flex-wrap:wrap;gap:.55rem .7rem;margin-top:auto}
.idea-featured-actions .copy-btn{min-height:2.2rem;padding:.4rem .88rem;font-size:.83rem}
.idea-secondary-btn{
  appearance:none;display:inline-flex;align-items:center;gap:.38rem;
  min-height:2.2rem;padding:.4rem .85rem;border-radius:10px;
  border:1px solid var(--line-strong);background:var(--surface-2);color:var(--ink);
  font-family:inherit;font-size:.83rem;font-weight:660;line-height:1;
  cursor:pointer;transition:background .15s,border-color .15s,color .15s;
}
.idea-secondary-btn:hover{border-color:var(--green);background:var(--green-soft);color:var(--green)}
.idea-featured-status{font-size:.78rem;color:var(--muted)}
.ideas{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:1rem;list-style:none;margin:0;padding:0}
@media(min-width:961px){.ideas>:last-child:nth-child(3n+1){grid-column:1/-1}}
.idea{
  display:flex;flex-direction:column;gap:.55rem;
  padding:1.3rem 1.3rem 1.4rem;border-radius:var(--radius-sm);
  background:var(--surface);border:1px solid var(--line);box-shadow:var(--shadow-sm);
  transition:transform .16s,box-shadow .16s,border-color .16s;
}
.idea:hover{transform:translateY(-2px);box-shadow:var(--shadow);border-color:var(--line-strong)}
.idea-top{display:flex;align-items:center;justify-content:space-between;gap:.6rem;margin-bottom:.15rem}
.idea-ico{display:grid;place-items:center;width:2.25rem;height:2.25rem;border-radius:10px;background:var(--surface-2);color:var(--green);border:1px solid var(--line)}
.idea-cat{font-size:.73rem;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:var(--faint)}
.idea h3{font-size:1.03rem;margin:0}
.idea p{font-size:.92rem;color:var(--muted);line-height:1.48;margin:0}
.cookbook-cta{
  display:inline-flex;align-items:center;gap:.4rem;
  padding:.58rem 1rem;border-radius:999px;
  background:var(--surface);border:1px solid var(--line-strong);
  color:var(--ink);font-size:.9rem;font-weight:680;text-decoration:none;
  box-shadow:var(--shadow-sm);white-space:nowrap;transition:border-color .15s,background .15s;
}
.cookbook-cta:hover{border-color:var(--green);background:var(--surface-2)}

/* Access & trust */
.trust-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:1rem}
.trust-card:first-child{grid-column:1/-1;display:grid;grid-template-columns:auto minmax(0,1fr) minmax(0,20rem);gap:.4rem 1.25rem;align-items:start;padding:1.4rem 1.5rem;background:linear-gradient(135deg,var(--surface) 0%,color-mix(in srgb,var(--green-soft) 45%,var(--surface)) 100%)}
.trust-card:first-child .icon{grid-row:1/3;width:2.6rem;height:2.6rem;padding:.6rem;border-radius:12px;background:var(--green-soft);margin:0}
.trust-card:first-child h3{font-size:1.1rem;grid-column:2}
.trust-card:first-child>p:not(.trust-note){grid-column:2;font-size:.94rem}
.trust-card:first-child .trust-note{grid-column:3;grid-row:1/3;margin:0}
.trust-card{padding:1.25rem 1.2rem;border-radius:var(--radius-sm);background:var(--surface);border:1px solid var(--line)}
.trust-card .icon{width:1.35rem;height:1.35rem;color:var(--green);margin-bottom:.65rem;display:block}
.trust-card h3{font-size:.98rem;margin-bottom:.32rem}
.trust-card p{font-size:.89rem;color:var(--muted);line-height:1.48;margin:0}
.trust-card .trust-note{
  margin-top:.65rem;padding:.5rem .62rem;border-radius:8px;
  background:var(--surface-2);border:1px solid var(--line);
  font-size:.76rem;color:var(--faint);line-height:1.42;
}
.trust-card .trust-note strong{color:var(--muted);font-weight:680}
.oss-strip{
  margin-top:1.15rem;padding:.95rem 1.15rem;border-radius:var(--radius-sm);
  background:var(--surface);border:1px solid var(--line);box-shadow:var(--shadow-sm);
  display:flex;align-items:center;justify-content:space-between;gap:1rem;flex-wrap:wrap;
}
.oss-left{display:flex;align-items:center;gap:.85rem;min-width:0;flex:1 1 20rem}
.oss-mark{
  display:grid;place-items:center;flex:none;
  width:2.35rem;height:2.35rem;border-radius:10px;
  background:var(--surface-2);border:1px solid var(--line);color:var(--muted);
}
.oss-mark svg{width:1.18rem;height:1.18rem;display:block}
.oss-copy{min-width:0}
.oss-copy>strong{display:block;font-size:.94rem;color:var(--ink);line-height:1.3}
.oss-copy p{margin:.12rem 0 0;font-size:.86rem;color:var(--muted);line-height:1.42}
.oss-copy code{white-space:nowrap}
.oss-link{
  display:inline-flex;align-items:center;gap:.45rem;flex:none;
  padding:.48rem .88rem;border-radius:999px;
  background:var(--surface-2);border:1px solid var(--line-strong);
  color:var(--ink);font:640 .84rem/1 var(--mono);text-decoration:none;
  transition:border-color .15s,background .15s,color .15s;
}
.oss-link svg{width:.95rem;height:.95rem;display:block;color:var(--muted);transition:color .15s}
.oss-link:hover{border-color:var(--green);background:var(--green-soft);color:var(--green)}
.oss-link:hover svg{color:var(--green)}

/* Pricing & zero lock-in teaser */
.pricing-head-links{display:flex;align-items:center;gap:.85rem;flex-wrap:wrap;font-size:.86rem;font-weight:650}
.pricing-head-links a{text-decoration:none}
.pricing-head-links a:hover{text-decoration:underline}
.pricing-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:.95rem;align-items:stretch}
.price-card{
  display:flex;flex-direction:column;gap:.75rem;
  padding:1.3rem 1.25rem;border-radius:var(--radius);
  background:var(--surface);border:1px solid var(--line);box-shadow:var(--shadow-sm);
}
.price-card.featured{
  border-color:color-mix(in srgb,var(--green) 58%,var(--line));
  box-shadow:0 0 0 1px color-mix(in srgb,var(--green) 22%,transparent),var(--shadow);
}
.price-top{display:flex;align-items:flex-start;justify-content:space-between;gap:.5rem}
.price-eyebrow{display:block;font-size:.7rem;font-weight:750;letter-spacing:.08em;text-transform:uppercase;color:var(--faint);margin-bottom:.18rem}
.price-card.featured .price-eyebrow{color:var(--green)}
.price-top h3{font-size:1.12rem;margin:0}
.price-tag{
  flex:none;padding:.24rem .62rem;border-radius:999px;
  background:var(--surface-2);border:1px solid var(--line);
  font:760 .85rem/1.1 inherit;color:var(--ink);white-space:nowrap;
}
.price-card.featured .price-tag{background:var(--green-soft);border-color:color-mix(in srgb,var(--green) 35%,transparent);color:var(--green)}
.price-sub{font-size:.8rem;color:var(--faint);margin:-.35rem 0 0}
.price-points{list-style:none;margin:0;padding:0;display:grid;gap:.45rem;font-size:.85rem;line-height:1.45;color:var(--muted)}
.price-points li{position:relative;padding-left:.95rem}
.price-points li::before{content:"";position:absolute;left:0;top:.52em;width:.36rem;height:.36rem;border-radius:50%;background:var(--green);opacity:.78}
.price-points strong{color:var(--ink);font-weight:680}
.price-cta{
  margin-top:auto;padding-top:.4rem;
  display:inline-flex;align-items:center;justify-content:center;gap:.38rem;
  min-height:2.35rem;padding:.45rem .85rem;border-radius:10px;
  border:1px solid var(--line-strong);background:var(--surface-2);color:var(--ink);
  font:660 .84rem/1 inherit;text-decoration:none;transition:background .15s,border-color .15s,color .15s;
}
.price-cta:hover{border-color:var(--green);background:var(--green-soft);color:var(--green);text-decoration:none}
.price-card.featured .price-cta{background:var(--green);border-color:var(--green);color:#fff}
.price-card.featured .price-cta:hover{background:var(--green-2);border-color:var(--green-2);color:#fff}
.pricing-note{
  margin-top:1.1rem;padding:.9rem 1.15rem;border-radius:var(--radius-sm);
  background:var(--paper-2);border:1px solid var(--line);
  font-size:.88rem;line-height:1.5;color:var(--muted);
}
.pricing-note strong{color:var(--ink)}

/* For agents & developers band */
.agents-band{
  margin-top:clamp(2.5rem,5vw,4rem);
  padding:clamp(1.6rem,3.6vw,2.6rem);
  border-radius:var(--radius);
  background:var(--stage);
  color:var(--stage-ink);
  border:1px solid var(--stage-border);
  box-shadow:var(--shadow-lg);
}
.agents-band .eyebrow{color:var(--stage-eyebrow)}
.agents-band h2{color:var(--stage-ink);margin-bottom:.5rem}
.agents-band .band-lead{color:var(--stage-muted);max-width:44rem;font-size:1rem;margin-bottom:1.5rem}
.agent-links{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:.8rem;list-style:none;margin:0;padding:0}
.agent-links a{
  display:flex;flex-direction:column;gap:.25rem;height:100%;
  padding:1rem 1.1rem;border-radius:var(--radius-sm);
  background:var(--stage-btn-bg);border:1px solid var(--stage-btn-border);
  color:var(--stage-ink);text-decoration:none;
  transition:background .15s,border-color .15s,transform .12s;
}
.agent-links a:hover{background:var(--stage-btn-hover);border-color:var(--stage-btn-hover-border);transform:translateY(-1px)}
.agent-links strong{font-size:.96rem;display:flex;align-items:center;justify-content:space-between;gap:.5rem}
.agent-links span{font-size:.84rem;color:var(--stage-muted);line-height:1.42}
.agent-links code{align-self:flex-start;margin-top:auto;padding-top:.4rem;font:500 .76rem/1.3 var(--mono);color:var(--stage-code-ink);background:none;border:0}

/* Namesake */
.namesake{
  margin-top:2.5rem;padding:1.35rem 1.5rem;border-radius:var(--radius-sm);
  background:var(--paper-2);border:1px solid var(--line);
  display:flex;align-items:flex-start;gap:1rem;
}
.namesake img{width:40px;height:40px;border-radius:10px;flex:none;margin-top:.1rem}
.namesake-copy{min-width:0;max-width:50rem}
.namesake-copy strong.namesake-lead{display:block;color:var(--ink);font-size:.97rem;margin-bottom:.35rem}
.namesake-list{list-style:none;margin:0;padding:0;display:grid;gap:.3rem}
.namesake-list li{position:relative;padding-left:1.25rem;color:var(--muted);font-size:.94rem;line-height:1.48}
.namesake-list li::before{content:"—";position:absolute;left:0;color:var(--green);font-weight:700}
.namesake-list strong{color:var(--ink)}

@media(max-width:960px){
  .hero-grid{grid-template-columns:1fr;text-align:left}
  .hero .brand-art{max-width:26rem}
  .pillars,.idea-featured{grid-template-columns:1fr}
  .ideas,.trust-grid,.agent-links{grid-template-columns:repeat(2,minmax(0,1fr))}
  .trust-card:first-child{grid-template-columns:auto minmax(0,1fr)}
  .trust-card:first-child .trust-note{grid-column:1/-1;grid-row:auto;margin-top:.4rem}
  .pricing-grid{grid-template-columns:repeat(2,minmax(0,1fr))}
}
@media(max-width:760px){
  .prompt-inputs{grid-template-columns:1fr}
  .timeline{display:block;margin:1.75rem 0 0}
  .timeline::before{top:1.35rem;bottom:1.6rem;left:1.35rem;right:auto;width:2px;height:auto;background:linear-gradient(180deg,var(--green) 0%,var(--green-2) 66%,var(--orange) 100%)}
  .timeline li{flex-direction:row;align-items:flex-start;text-align:left;gap:1.15rem;padding:0 0 1.65rem}
  .timeline li:last-child{padding-bottom:0}
  .step-num{margin:0}
  .timeline p{max-width:none}
  .pieces-flow{grid-template-columns:1fr;gap:.45rem}
  .piece-link svg{transform:rotate(90deg)}
}
@media(max-width:620px){
  .hero{border-radius:1.25rem}
  .hero-grid{padding:1.25rem 1.2rem 1.5rem}
  .hero-copy h1{font-size:clamp(1.85rem,7.8vw,2.5rem);white-space:normal}
  .hero-ribbon{padding:.8rem 1.2rem}
  .prompt-bar,.prompt-inputs,.prompt-body,.reply-strip{padding-left:1rem;padding-right:1rem}
  .prompt-quote{max-height:20rem;overflow:auto}
  .reply-strip{grid-template-columns:1fr;gap:.65rem}
  .ideas,.trust-grid,.agent-links,.pricing-grid{grid-template-columns:1fr}
  .trust-card:first-child{grid-template-columns:1fr;padding:1.2rem}
  .trust-card:first-child .icon,.trust-card:first-child h3,.trust-card:first-child>p:not(.trust-note){grid-column:1;grid-row:auto}
  .idea-featured{padding:1.15rem 1.05rem}
  .idea-featured-setup{padding:.9rem}
  .namesake{padding:1.1rem 1.15rem}
}
${darkCss(`
  .hero .brand-art img{filter:drop-shadow(0 16px 28px rgba(0,0,0,.38))}
  .agents-band{background:linear-gradient(135deg,#142b22 0%,#1a362a 55%,#272d1d 100%)}
  .cta{color:#1d110a}
  .copy-btn,.step-num,.price-card.featured .price-cta{color:#081b12}
  .timeline li:last-child .step-num{color:#1d110a}
`)}
`;

export function landingPage(publicBase: string, options?: { editable?: boolean; signedIn?: boolean; email?: string | null; homeUrl?: string | null }): string {
  const editable = Boolean(options?.editable);
  const signedIn = Boolean(options?.signedIn);
  const homeHref = "/home";
  const homeLabel = signedIn ? options?.homeUrl ? "Open my Home" : "Open my Tendrils" : "Get started";
  const base = escapeHtml(publicBase);
  const rawHost = hostFromBase(publicBase);
  const vars = { host: rawHost, base: publicBase };
  const h = SITE_COPY.home;
  const c = (key: string, template: string) => copyAttrs(key, template, editable);
  const txt = (template: string) => renderCopyText(template, vars);
  const prompts = h.start.prompts.map((p) => ({
    label: p.label,
    raw: p.text,
    plain: renderCopyPlain(p.text, vars),
  }));
  const initialPrompt = buildAgentPrompt(publicBase);

  const head = `<meta name="description" content="A face for your agent: a live dashboard page you can talk to and reshape with your requests, backed by shared database state, device sensors, and private guest invites.">` +
    `<meta property="og:type" content="website">` +
    `<meta property="og:title" content="Tendriller — ${escapeHtml(h.hero.title)}">` +
    `<meta property="og:description" content="Give your agent eyes, ears, and a form of expression — a private dashboard page with shared database state, sensors, and guest invites.">` +
    `<meta property="og:image" content="${base}/_tendril/brand/logo.png">` +
    `<link rel="alternate" type="text/markdown" href="${base}/agent.md" title="Agent instructions">` +
    `<link rel="alternate" type="text/plain" href="${base}/llms.txt" title="Documentation index">` +
    `<link rel="service-desc" type="application/json" href="${base}/.well-known/tendriller.json">`;

  const nav = `<nav aria-label="Main navigation">` +
    `<a class="hide-sm" href="#how">How it works</a>` +
    `<a class="hide-sm" href="#ideas">Examples</a>` +
    `<a href="/pricing">Pricing</a>` +
    `<a class="hide-xs" href="${base}/docs/BUILD_AN_APP.md">${escapeHtml(h.hero.ctaAgent)}</a>` +
    `<a class="nav-pill" href="${homeHref}">${signedIn ? '<span class="live-dot" aria-hidden="true" style="width:.46rem;height:.46rem"></span>' : ""}${homeLabel}</a>` +
    `<a class="hide-xs" href="https://github.com/werg/tendriller">GitHub</a>` +
    `</nav>`;

  const footer = `<span>Tendriller</span><span class="foot-links">` +
    `<a href="/pricing">Pricing</a>` +
    `<a href="/self-host">Self-host</a>` +
    `<a href="${base}/agents">Platforms</a>` +
    `<a href="/home">${homeLabel}</a>` +
    `<a href="${base}/docs/BUILD_AN_APP.md">${escapeHtml(h.hero.ctaAgent)}</a>` +
    `<a href="https://cookbooks.tendriller.dev/">Cookbooks</a>` +
    `<a href="https://github.com/werg/tendriller">GitHub</a>` +
    `<a href="/terms">Terms</a>` +
    `<a href="/privacy">Privacy</a>` +
    `<a href="/status">Status</a>` +
    `</span>`;

  const signedInBanner = signedIn
    ? `<section class="home-welcome-banner" aria-label="Your Tendriller account">` +
      `<div class="home-welcome-copy">` +
      `<span class="home-welcome-kicker"><span class="live-dot" aria-hidden="true" style="width:.46rem;height:.46rem"></span>Signed in${options?.email ? ` · ${escapeHtml(options.email)}` : ""}</span>` +
      `<strong>${options?.homeUrl ? "Your Personal Home" : "Your Tendrils"}</strong>` +
      `<p>${options?.homeUrl ? "Open Home to manage pages, connected devices, and recovery." : "Open your pages or choose how to manage access."}</p>` +
      `</div>` +
      `<div class="home-welcome-actions">` +
      `<a class="home-welcome-cta" href="/home">${icon("home")} ${homeLabel} ${icon("arrow")}</a>` +
      `<a class="home-welcome-sec" href="/dashboard/billing">${icon("sliders")} Billing &amp; plan</a>` +
      `</div>` +
      `</section>`
    : "";

  const body = `
  ${signedInBanner}
  <section class="hero" aria-labelledby="hero-title">
    <div class="hero-grid">
      <div class="hero-art">${brandLogo}</div>
      <div class="hero-copy">
        ${(editable || h.hero.pill.trim()) ? `<span class="hero-pill"><span class="live-dot" aria-hidden="true"></span><span${c("home.hero.pill", h.hero.pill)}>${txt(h.hero.pill)}</span></span>` : ""}
        <h1 id="hero-title"${c("home.hero.title", h.hero.title)}>${txt(h.hero.title)}</h1>
        ${(editable || h.hero.lead.trim()) ? `<p class="lead"${c("home.hero.lead", h.hero.lead)}>${txt(h.hero.lead)}</p>` : ""}
        ${(editable || h.hero.sub.trim()) ? `<p class="sub"${c("home.hero.sub", h.hero.sub)}>${txt(h.hero.sub)}</p>` : ""}
        <div class="actions">
          <a class="cta" href="#start"><span${c("home.hero.ctaPrimary", h.hero.ctaPrimary)}>${txt(h.hero.ctaPrimary)}</span></a>
          <a class="button" href="${base}/docs/BUILD_AN_APP.md">${icon("terminal")} <span${c("home.hero.ctaAgent", h.hero.ctaAgent)}>${txt(h.hero.ctaAgent)}</span></a>
          <a class="hero-link" href="https://cookbooks.tendriller.dev/"><span${c("home.hero.ctaCookbooks", h.hero.ctaCookbooks)}>${txt(h.hero.ctaCookbooks)}</span> ${icon("arrow")}</a>
        </div>
      </div>
    </div>
    <div class="hero-ribbon" aria-label="Supported capabilities">
      <span class="hero-ribbon-label"${c("home.hero.ribbonLabel", h.hero.ribbonLabel)}>${txt(h.hero.ribbonLabel)}</span>
      <ul class="hero-ribbon-list">
        ${h.hero.ribbon.map((item, i) => `<li${c(`home.hero.ribbon.${i}`, item)}>${txt(item)}</li>`).join("")}
      </ul>
    </div>
  </section>

  <section id="start" class="section flush-top" aria-labelledby="start-title">
    <div class="start-head">
      <span class="eyebrow"${c("home.start.eyebrow", h.start.eyebrow)}>${txt(h.start.eyebrow)}</span>
      <h2 id="start-title"${c("home.start.title", h.start.title)}>${txt(h.start.title)}</h2>
      ${(editable || h.start.p1.trim()) ? `<p${c("home.start.p1", h.start.p1)}>${txt(h.start.p1)}</p>` : ""}
      ${(editable || h.start.p2.trim()) ? `<p${c("home.start.p2", h.start.p2)}>${txt(h.start.p2)}</p>` : ""}
      <p>Connecting an existing app or using a specific client? <a href="${base}/agents">Find your agent platform guide</a>.</p>
    </div>

    <div class="prompt-card" aria-label="Agent prompt builder">
      <div class="prompt-bar">
        <span class="prompt-label"${c("home.start.promptLabel", h.start.promptLabel)}>${txt(h.start.promptLabel)}</span>
        <div class="idea-chips" role="group" aria-label="Example ideas">
          <span class="idea-chips-label">Try an idea:</span>
          ${prompts.map((p, i) => `<button type="button" class="idea-chip" data-idea="${escapeHtml(p.plain)}" data-idea-index="${i}" aria-pressed="false">${escapeHtml(p.label)}</button>`).join("")}
        </div>
      </div>

      <div class="prompt-inputs">
        <div class="prompt-field">
          <label class="prompt-field-label" for="prompt-email">
            <span${c("home.start.emailLabel", h.start.emailLabel)}>${txt(h.start.emailLabel)}</span>
            <span class="prompt-field-opt">GitHub or Google</span>
          </label>
          <input id="prompt-email" class="prompt-input" type="email" autocomplete="email" inputmode="email" maxlength="254" placeholder="Your GitHub or Google email">
          <p class="prompt-field-hint" id="email-hint"${c("home.start.emailHint", h.start.emailHint)}>${txt(h.start.emailHint)}</p>
        </div>
        <div class="prompt-field">
          <label class="prompt-field-label" for="prompt-idea">
            <span${c("home.start.ideaLabel", h.start.ideaLabel)}>${txt(h.start.ideaLabel)}</span>
            <button type="button" id="clear-idea" class="idea-clear" hidden>Clear</button>
          </label>
          <textarea id="prompt-idea" class="prompt-textarea" rows="3" maxlength="2000" placeholder="Describe your app, shared database, sensors, or voice controls — or pick an example above"></textarea>
          <p class="prompt-field-hint"${c("home.start.ideaHint", h.start.ideaHint)}>${txt(h.start.ideaHint)}</p>
        </div>
      </div>

      <div class="prompt-body">
        <div class="prompt-preview-bar">
          <span class="prompt-preview-label">Ready-to-paste instructions</span>
          <span class="email-pill" id="email-pill" data-state="empty">No email set</span>
        </div>
        <pre id="prompt-text" class="prompt-quote" tabindex="0">${escapeHtml(initialPrompt)}</pre>
        <div class="prompt-foot">
          <div class="prompt-foot-left">
            <button type="button" id="copy-prompt" class="copy-btn">${icon("copy")}<span>Copy prompt</span></button>
            <span class="prompt-hint" id="copy-status" role="status" aria-live="polite"${c("home.start.promptHint", h.start.promptHint)}>${txt(h.start.promptHint)}</span>
          </div>
          <a class="prompt-doc-link" href="${base}/docs/BUILD_AN_APP.md">Full guide (.md)</a>
        </div>
      </div>

      <div class="reply-strip">
        ${h.start.replyStrip.map((r, i) => `<div><strong${c(`home.start.replyStrip.${i}.title`, r.title)}>${txt(r.title)}</strong><span${c(`home.start.replyStrip.${i}.body`, r.body)}>${txt(r.body)}</span></div>`).join("")}
      </div>
    </div>
  </section>

  <section class="section" aria-labelledby="pillars-title">
    <div class="section-head">
      <div class="section-head-copy">
        <span class="eyebrow"${c("home.pillars.eyebrow", h.pillars.eyebrow)}>${txt(h.pillars.eyebrow)}</span>
        <h2 id="pillars-title"${c("home.pillars.title", h.pillars.title)}>${txt(h.pillars.title)}</h2>
        ${(editable || h.pillars.lead.trim()) ? `<p${c("home.pillars.lead", h.pillars.lead)}>${txt(h.pillars.lead)}</p>` : ""}
      </div>
    </div>
    <div class="pillars">
      ${h.pillars.items.map((item, i) => `<article class="pillar${item.warm ? " warm" : ""}">
        <span class="pillar-ico">${icon(item.icon)}</span>
        <h3${c(`home.pillars.items.${i}.title`, item.title)}>${txt(item.title)}</h3>
        <p${c(`home.pillars.items.${i}.body`, item.body)}>${txt(item.body)}</p>
        <div class="tag-row">${item.tags.map((t, j) => `<span class="tag"${c(`home.pillars.items.${i}.tags.${j}`, t)}>${txt(t)}</span>`).join("")}</div>
      </article>`).join("")}
    </div>
  </section>

  <section id="how" class="section" aria-labelledby="how-title">
    <div class="section-head">
      <div class="section-head-copy">
        <span class="eyebrow"${c("home.how.eyebrow", h.how.eyebrow)}>${txt(h.how.eyebrow)}</span>
        <h2 id="how-title"${c("home.how.title", h.how.title)}>${txt(h.how.title)}</h2>
        <p${c("home.how.lead", h.how.lead)}>${txt(h.how.lead)}</p>
      </div>
    </div>
    <ol class="timeline">
      ${h.how.steps.map((step, i) => `<li><span class="step-num" aria-hidden="true">${i + 1}</span><div><h3${c(`home.how.steps.${i}.title`, step.title)}>${txt(step.title)}</h3><p${c(`home.how.steps.${i}.body`, step.body)}>${txt(step.body)}</p></div></li>`).join("")}
    </ol>
    <div class="pieces-card" aria-labelledby="pieces-title">
      <div class="pieces-head">
        <span id="pieces-title" class="pieces-head-title"${c("home.how.piecesTitle", h.how.piecesTitle)}>${txt(h.how.piecesTitle)}</span>
        <span class="pieces-head-help">Stuck on a step? <a href="${base}/docs/TROUBLESHOOTING.md">Setup help →</a></span>
      </div>
      <div class="pieces-flow">
        ${h.how.pieces.map((piece, i) => {
          const role = i === 0 ? "devices" : i === 1 ? "host" : "agent";
          const arrow = i < h.how.pieces.length - 1
            ? `<div class="piece-link" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9h16m0 0-3.5-3.5M20 9l-3.5 3.5"/><path d="M20 15H4m0 0 3.5-3.5M4 15l3.5 3.5"/></svg></div>`
            : "";
          return `<div class="piece" data-role="${role}">
            <div class="piece-top">
              <span class="piece-ico">${icon(piece.icon)}</span>
              <span class="piece-badge"${c(`home.how.pieces.${i}.badge`, piece.badge)}>${txt(piece.badge)}</span>
            </div>
            <h3${c(`home.how.pieces.${i}.title`, piece.title)}>${txt(piece.title)}</h3>
            <p${c(`home.how.pieces.${i}.body`, piece.body)}>${txt(piece.body)}</p>
          </div>${arrow}`;
        }).join("")}
      </div>
    </div>
  </section>

  <section id="ideas" class="section" aria-labelledby="ideas-title">
    <div class="section-head">
      <div class="section-head-copy">
        <span class="eyebrow"${c("home.ideas.eyebrow", h.ideas.eyebrow)}>${txt(h.ideas.eyebrow)}</span>
        <h2 id="ideas-title"${c("home.ideas.title", h.ideas.title)}>${txt(h.ideas.title)}</h2>
        ${(editable || h.ideas.lead.trim()) ? `<p${c("home.ideas.lead", h.ideas.lead)}>${txt(h.ideas.lead)}</p>` : ""}
      </div>
      <a class="cookbook-cta" href="https://cookbooks.tendriller.dev/"><span${c("home.ideas.cta", h.ideas.cta)}>${txt(h.ideas.cta)}</span> ${icon("arrow")}</a>
    </div>
    <article id="session-remote" class="idea-featured" aria-labelledby="session-remote-title">
      <div class="idea-featured-copy">
        <span class="idea-featured-eyebrow">${icon("terminal")}<span${c("home.ideas.featured.eyebrow", h.ideas.featured.eyebrow)}>${txt(h.ideas.featured.eyebrow)}</span></span>
        <h3 id="session-remote-title"${c("home.ideas.featured.title", h.ideas.featured.title)}>${txt(h.ideas.featured.title)}</h3>
        <p class="idea-featured-body"${c("home.ideas.featured.body", h.ideas.featured.body)}>${txt(h.ideas.featured.body)}</p>
        <p class="idea-featured-note"${c("home.ideas.featured.note", h.ideas.featured.note)}>${txt(h.ideas.featured.note)}</p>
        <div class="harness-pills" aria-label="Supported coding harnesses">
          ${h.ideas.featured.harnesses.map((item, i) => `<span class="harness-pill"><span${c(`home.ideas.featured.harnesses.${i}.name`, item.name)}>${txt(item.name)}</span><code${c(`home.ideas.featured.harnesses.${i}.file`, item.file)}>${escapeHtml(item.file)}</code></span>`).join("")}
        </div>
      </div>
      <div class="idea-featured-setup">
        <div class="idea-featured-setup-head">
          <span class="idea-featured-setup-title"${c("home.ideas.featured.stepsTitle", h.ideas.featured.stepsTitle)}>${txt(h.ideas.featured.stepsTitle)}</span>
          <a class="prompt-doc-link" href="${base}/docs/SESSION_PAGES.md"><span${c("home.ideas.featured.guideLabel", h.ideas.featured.guideLabel)}>${txt(h.ideas.featured.guideLabel)}</span></a>
        </div>
        <pre id="session-remote-cmds" class="idea-featured-code" tabindex="0"${c("home.ideas.featured.commands", h.ideas.featured.commands)}>${escapeHtml(h.ideas.featured.commands)}</pre>
        <div class="idea-featured-actions">
          <button type="button" id="copy-session-cmds" class="copy-btn">${icon("copy")}<span${c("home.ideas.featured.copyLabel", h.ideas.featured.copyLabel)}>${txt(h.ideas.featured.copyLabel)}</span></button>
          <button type="button" id="load-session-prompt" class="idea-secondary-btn" data-idea="${escapeHtml(renderCopyPlain(h.ideas.featured.promptText, vars))}"><span${c("home.ideas.featured.promptCta", h.ideas.featured.promptCta)}>${txt(h.ideas.featured.promptCta)}</span> ${icon("arrow")}</button>
          <span id="session-cmds-status" class="idea-featured-status" role="status" aria-live="polite"></span>
        </div>
      </div>
    </article>
    <ul class="ideas">
      ${h.ideas.items.map((item, i) => `<li class="idea">
        <div class="idea-top"><span class="idea-ico">${icon(item.icon)}</span><span class="idea-cat"${c(`home.ideas.items.${i}.cat`, item.cat)}>${txt(item.cat)}</span></div>
        <h3${c(`home.ideas.items.${i}.title`, item.title)}>${txt(item.title)}</h3>
        <p${c(`home.ideas.items.${i}.body`, item.body)}>${txt(item.body)}</p>
      </li>`).join("")}
    </ul>
  </section>

  <section class="section" aria-labelledby="access-title">
    <div class="section-head">
      <div class="section-head-copy">
        <span class="eyebrow"${c("home.access.eyebrow", h.access.eyebrow)}>${txt(h.access.eyebrow)}</span>
        <h2 id="access-title"${c("home.access.title", h.access.title)}>${txt(h.access.title)}</h2>
        ${(editable || h.access.lead.trim()) ? `<p${c("home.access.lead", h.access.lead)}>${txt(h.access.lead)}</p>` : ""}
      </div>
    </div>
    <div class="trust-grid">
      ${h.access.items.map((item, i) => `<div class="trust-card">${icon(item.icon)}<h3${c(`home.access.items.${i}.title`, item.title)}>${txt(item.title)}</h3><p${c(`home.access.items.${i}.body`, item.body)}>${txt(item.body)}</p>${"note" in item && item.note ? `<p class="trust-note"${c(`home.access.items.${i}.note`, item.note)}>${txt(item.note)}</p>` : ""}</div>`).join("")}
    </div>
    <div class="oss-strip">
      <div class="oss-left">
        <span class="oss-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/></svg></span>
        <div class="oss-copy">
          <strong${c("home.access.openSourceTitle", h.access.openSourceTitle)}>${txt(h.access.openSourceTitle)}</strong>
          <p${c("home.access.openSourceNote", h.access.openSourceNote)}>${txt(h.access.openSourceNote)}</p>
        </div>
      </div>
      <div style="display:flex;align-items:center;gap:.55rem;flex-wrap:wrap">
        <a class="oss-link" href="${base}/self-host"><span>Self-host &amp; migrate</span> ${icon("arrow")}</a>
        <a class="oss-link" href="https://github.com/werg/tendriller"><span>werg/tendriller</span> ${icon("arrow")}</a>
      </div>
    </div>
  </section>

  <section id="pricing" class="section" aria-labelledby="pricing-title">
    <div class="section-head">
      <div class="section-head-copy">
        <span class="eyebrow"${c("home.pricing.eyebrow", h.pricing.eyebrow)}>${txt(h.pricing.eyebrow)}</span>
        <h2 id="pricing-title"${c("home.pricing.title", h.pricing.title)}>${txt(h.pricing.title)}</h2>
        ${(editable || h.pricing.lead.trim()) ? `<p${c("home.pricing.lead", h.pricing.lead)}>${txt(h.pricing.lead)}</p>` : ""}
      </div>
      <div class="pricing-head-links">
        <a class="cookbook-cta" href="${base}/pricing"><span${c("home.pricing.ctaPricing", h.pricing.ctaPricing)}>${txt(h.pricing.ctaPricing)}</span> ${icon("arrow")}</a>
        <a href="${base}/pricing.md" title="Machine-readable pricing Markdown for AI agents">Pricing (.md)</a>
      </div>
    </div>
    <div class="pricing-grid">
      ${h.pricing.tiers.map((tier, i) => `<article class="price-card${tier.featured ? " featured" : ""}">
        <div class="price-top">
          <div>
            <span class="price-eyebrow"${c(`home.pricing.tiers.${i}.eyebrow`, tier.eyebrow)}>${txt(tier.eyebrow)}</span>
            <h3${c(`home.pricing.tiers.${i}.name`, tier.name)}>${txt(tier.name)}</h3>
          </div>
          <span class="price-tag"${c(`home.pricing.tiers.${i}.price`, tier.price)}>${txt(tier.price)}</span>
        </div>
        <p class="price-sub"${c(`home.pricing.tiers.${i}.sub`, tier.sub)}>${txt(tier.sub)}</p>
        <ul class="price-points">
          ${tier.points.map((pt, j) => `<li${c(`home.pricing.tiers.${i}.points.${j}`, pt)}>${txt(pt)}</li>`).join("")}
        </ul>
        <a class="price-cta" href="${base}${tier.href}"><span${c(`home.pricing.tiers.${i}.cta`, tier.cta)}>${txt(tier.cta)}</span> ${icon("arrow")}</a>
      </article>`).join("")}
    </div>
    <p class="pricing-note"${c("home.pricing.guarantee", h.pricing.guarantee)}>${txt(h.pricing.guarantee)}</p>
  </section>

  <section class="agents-band" aria-labelledby="agents-title">
    <span class="eyebrow">${icon("terminal")} <span${c("home.agentsBand.eyebrow", h.agentsBand.eyebrow)}>${txt(h.agentsBand.eyebrow)}</span></span>
    <h2 id="agents-title"${c("home.agentsBand.title", h.agentsBand.title)}>${txt(h.agentsBand.title)}</h2>
    <p class="band-lead"${c("home.agentsBand.lead", h.agentsBand.lead)}>${txt(h.agentsBand.lead)}</p>
    <ul class="agent-links">
      ${h.agentsBand.items.map((item, i) => `<li><a href="${base}${item.href}"><strong><span${c(`home.agentsBand.items.${i}.title`, item.title)}>${txt(item.title)}</span> ${icon("arrow")}</strong><span${c(`home.agentsBand.items.${i}.body`, item.body)}>${txt(item.body)}</span><code>${escapeHtml(item.href)}</code></a></li>`).join("")}
    </ul>
  </section>

  <aside class="namesake" aria-label="About the name">
    <img src="/_tendril/brand/icon-64.png" alt="" width="40" height="40">
    <div class="namesake-copy">
      <strong class="namesake-lead"${c("home.namesake.lead", h.namesake.lead)}>${txt(h.namesake.lead)}</strong>
      <ul class="namesake-list">
        ${h.namesake.points.map((pt, i) => `<li><span${c(`home.namesake.points.${i}`, pt)}>${txt(pt)}</span></li>`).join("")}
      </ul>
    </div>
  </aside>`;

  const scriptConfig = JSON.stringify({
    base: publicBase.replace(/\/+$/, ""),
    hint: h.start.promptHint,
    pageCreationPrompt: PAGE_CREATION_PROMPT,
    deliveryPrompt: DELIVERY_PROMPT,
  }).replace(/</g, "\\u003c");

  const script = `<script>
(()=>{
  const cfg=${scriptConfig};
  const emailEl=document.getElementById('prompt-email');
  const ideaEl=document.getElementById('prompt-idea');
  const clearBtn=document.getElementById('clear-idea');
  const pill=document.getElementById('email-pill');
  const text=document.getElementById('prompt-text');
  const copy=document.getElementById('copy-prompt');
  const status=document.getElementById('copy-status');
  const chips=[...document.querySelectorAll('.idea-chip')];
  if(!text||!copy)return;
  const emailRe=/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/;
  const safeArgRe=/^[A-Za-z0-9._%+@:-]+$/;
  const shellArg=(s)=>safeArgRe.test(s)?s:"'"+s.replace(/'/g,"'\\\\''")+"'";
  const emailState=()=>{
    const raw=(emailEl?.value||'').trim();
    if(!raw)return{raw:'',valid:'',state:'empty'};
    if(emailRe.test(raw)&&raw.length<=254)return{raw,valid:raw,state:'valid'};
    return{raw,valid:'',state:'invalid'};
  };
  const render=()=>{
    const em=emailState();
    const idea=(ideaEl?.value||'').trim();
    const ownerArg=em.valid?shellArg(em.valid):'"$OWNER_EMAIL"';
    const b=cfg.base;
    text.textContent=[
      'Build me a live Tendriller app using service origin '+b+'.',
      'Do not open the HTML homepage in a browser; fetch JSON/Markdown endpoints directly over HTTP.',
      '',
      'What to build:',
      idea||'(Ask me what I want to build before creating the page, unless I add it below.)',
      '',
      'Owner sign-in email: '+(em.valid||'(not provided — ask me for my GitHub or Google email before running workspace init, unless using account-linked MCP)'),
      '',
      'The recipe below uses the standalone \`tendril\` binary (no Node or npm needed) in a fresh folder, or an existing workspace checked with \`tendril status\`.',
      '1. Preflight: GET '+b+'/api/readiness, '+b+'/api/service, and '+b+'/.well-known/tendriller.json. Require mode === "open" and creation.available === true; stop and report if not.',
      '2. Install the tendril CLI from this service (one command; it carries its own Node, the starter templates and the @tendriller/kit helpers, and refuses a download whose SHA-256 differs from the release SHA256SUMS). Skip it if \`tendril --version\` already prints readiness build.coreRelease:',
      '   - macOS and Linux: curl -fsSL '+b+'/install.sh | sh',
      '   - Windows (x64): powershell -ExecutionPolicy Bypass -c "irm '+b+'/install.ps1 | iex"',
      '   - For updates, pin the trusted release log and run tendril upgrade --check before tendril upgrade. Only on Node 24+, the npm kit is an alternative: '+b+'/docs/BUILD_AN_APP.md#alternative-the-npm-kit-on-node-24',
      '3. Register agent once (keep .tendriller/ private; never publish it):',
      '   - Direct: tendril workspace init --service '+b+' --owner '+ownerArg+' --handle <handle>',
      '   - Account-linked MCP ('+b+'/mcp): run \`tendril workspace key --service '+b+' --handle <handle>\`, call \`register_agent\`, save result to .tendriller/register-agent-result.json, then run \`tendril workspace adopt --service '+b+' --credential .tendriller/register-agent-result.json\`',
      ...cfg.pageCreationPrompt,
      ...cfg.deliveryPrompt,
      '',
      'Markdown docs (fetch over HTTP only if needed):',
      '- Build walkthrough: '+b+'/docs/BUILD_AN_APP.md',
      '- CLI install and upgrade (no Node/npm): '+b+'/docs/tools/CLI.md#install',
      '- Capabilities (UI, SQL, camera, voice, sensors): '+b+'/docs/CAPABILITIES.md',
      '- Central Project Command Center for multi-agent coding repos (shared DB, channels, worktrees, plans, machines): '+b+'/docs/PROJECT_HUB.md',
      '- Per-repo coding-session remote control (Claude Code, Codex, Antigravity): '+b+'/docs/SESSION_PAGES.md',
      '- State models & delivery checklist: '+b+'/docs/STATE_MODELS.md | '+b+'/docs/AGENT_DELIVERY.md',
      '- Harness-specific listening setup: '+b+'/docs/CONVERSATION_DELIVERY.md#qualify-the-host-during-setup',
      '- ChatGPT Dot setup: '+b+'/docs/CHATGPT_INTEGRATION.md#scheduled-listener-for-dots',
      '- Doc index: '+b+'/llms.txt',
    ].join('\\n');
    if(emailEl)emailEl.setAttribute('aria-invalid',em.state==='invalid'?'true':'false');
    if(pill){
      pill.dataset.state=em.state;
      pill.textContent=em.state==='valid'?'Tied to '+em.valid:em.state==='invalid'?'Finish typing a valid email':'No email set';
    }
    if(clearBtn)clearBtn.hidden=!idea;
    for(const ch of chips){
      ch.setAttribute('aria-pressed',String((ch.dataset.idea||'').trim()===idea&&idea.length>0));
    }
  };
  emailEl?.addEventListener('input',()=>{render();if(status)status.textContent=cfg.hint;});
  ideaEl?.addEventListener('input',()=>{render();if(status)status.textContent=cfg.hint;});
  clearBtn?.addEventListener('click',()=>{
    if(ideaEl){ideaEl.value='';ideaEl.focus();}
    render();
    if(status)status.textContent=cfg.hint;
  });
  for(const ch of chips){
    ch.addEventListener('click',()=>{
      const next=ch.dataset.idea||'';
      if(ideaEl){
        ideaEl.value=ch.getAttribute('aria-pressed')==='true'?'':next;
      }
      render();
      if(status)status.textContent=cfg.hint;
    });
  }
  let timer;
  copy.addEventListener('click',async()=>{
    render();
    const val=text.textContent||'';
    const em=emailState();
    const idea=(ideaEl?.value||'').trim();
    const okMsg=em.state==='valid'
      ?(idea?'Copied! Paste straight into your agent to start building.':'Copied! Paste into your agent and add what you want to build.')
      :(em.state==='invalid'
        ?'Copied! Finish your email above to pre-fill it, or give it to your agent in chat.'
        :'Copied! No dummy email included — your agent will ask for your sign-in email before registering.');
    try{
      await navigator.clipboard.writeText(val);
      const label=copy.querySelector('span');
      if(label)label.textContent='Copied!';
      if(status)status.textContent=okMsg;
      clearTimeout(timer);
      timer=setTimeout(()=>{if(label)label.textContent='Copy prompt';},2400);
    }catch{
      const r=document.createRange();r.selectNodeContents(text);
      const s=window.getSelection();s?.removeAllRanges();s?.addRange(r);
      if(status)status.textContent='Prompt selected — press Ctrl/Cmd+C to copy.';
    }
  });
  const cmdsEl=document.getElementById('session-remote-cmds');
  const copyCmdsBtn=document.getElementById('copy-session-cmds');
  const cmdsStatus=document.getElementById('session-cmds-status');
  const loadSessionBtn=document.getElementById('load-session-prompt');
  let cmdsTimer;
  copyCmdsBtn?.addEventListener('click',async()=>{
    const val=(cmdsEl?.textContent||'').trim();
    if(!val)return;
    const label=copyCmdsBtn.querySelector('span');
    const orig=label?.textContent||'Copy commands';
    try{
      await navigator.clipboard.writeText(val);
      if(label)label.textContent='Copied!';
      if(cmdsStatus)cmdsStatus.textContent='Copied setup commands.';
      clearTimeout(cmdsTimer);
      cmdsTimer=setTimeout(()=>{if(label)label.textContent=orig;},2200);
    }catch{
      if(cmdsEl){
        const r=document.createRange();r.selectNodeContents(cmdsEl);
        const s=window.getSelection();s?.removeAllRanges();s?.addRange(r);
      }
      if(cmdsStatus)cmdsStatus.textContent='Commands selected — press Ctrl/Cmd+C.';
    }
  });
  loadSessionBtn?.addEventListener('click',()=>{
    const next=loadSessionBtn.dataset.idea||'';
    if(ideaEl&&next){
      ideaEl.value=next;
      render();
      if(status)status.textContent='Loaded session remote-control prompt — copy and paste into your coding agent.';
      document.getElementById('start')?.scrollIntoView({behavior:'smooth',block:'start'});
      ideaEl.focus({preventScroll:true});
    }
  });
})();
</script>`;

  return renderShell({
    title: `Tendriller — ${escapeHtml(h.hero.title)}`,
    rawTitle: true,
    referrer: "",
    width: "wide",
    includeServiceComponents: false,
    head,
    extraCss: LANDING_CSS,
    nav,
    body,
    footer,
    script,
  });
}
