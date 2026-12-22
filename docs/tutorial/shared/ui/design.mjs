// @tendriller/kit/ui/design — the shared design foundation for Tendriller pages.
//
// Vanilla DOM, no framework, no innerHTML with data. Factories (`badge`, `chip`,
// `identityChip`, `renderValue`, …) return elements; `mount*` functions return
// handles `{ element, update?/render?, destroy() }`. Call `adoptDesign()` once.
// Read DESIGN.md beside this file for principles, voice and copy-paste examples.
import { formatRouteHash, parseRouteHash } from '../helpers/router.mjs';
import { anonymousLabel } from '../helpers/member-names.mjs';
import { presenceAgents, presenceOf } from '../helpers/presence.mjs';

import { TOKENS_STYLE, accentPalette, adoptTokens, contrastRatio, el, useStyle } from './foundation.mjs';

/** @typedef {import('./foundation.mjs').Child} Child */
/** An icon name from `ICON_NAMES`, an emoji or short text, or a node. @typedef {string | Node} IconSpec */
/** @typedef {Date | string | number} TimeValue */
/** Who a public key belongs to. @typedef {{ name?: string, kind?: string, you?: boolean }} Identity */
/** @typedef {{ publicKey?: string, public_key?: string, key?: string, name?: string, label?: string, handle?: string, kind?: string }} RosterEntry */
/** @typedef {readonly RosterEntry[] | { readonly members?: readonly RosterEntry[], readonly agents?: readonly RosterEntry[] }} Roster */
/** @typedef {(publicKey: string) => Identity | null | undefined} IdentityResolver */
/** A menu row, a `{ section }` heading, or `'-'` for a rule. @typedef {'-' | { section?: string, label?: string, hint?: string, icon?: IconSpec, run?: () => unknown, href?: string, tone?: string }} MenuItem */
/**
 * The parts of a session status the sync pill reads.
 * @typedef {{ extensions?: { history?: string }, pendingOperations?: number, materializationError?: unknown, database?: string, snapshot?: string }} SyncStatus
 */
/** @typedef {{ kind: 'saved' | 'syncing' | 'offline' | 'joining' | 'current' | 'attention', label: string, detail: string, pending: number }} SyncState */
/** What a sheet's `render` keeps: nothing, a cleanup function, or `{ update?, destroy? }`. @typedef {{ update?(): unknown, destroy?(): unknown }} SheetContent */
/**
 * @typedef {object} Sheet
 * @property {HTMLDialogElement} element
 * @property {HTMLDivElement} body
 * @property {HTMLDivElement} footer
 * @property {(id: string) => string} href
 * @property {(id: string) => void} open
 * @property {() => void} close
 * @property {string | null} current
 * @property {(text: string) => void} setTitle
 * @property {(text?: string | null) => void} setSubtitle
 * @property {() => void} refresh
 * @property {() => void} destroy
 */
/** @typedef {{ label: string, run(): unknown, icon?: IconSpec }} EmptyAction */
/** @typedef {{ icon?: IconSpec, title?: string, body?: Child, action?: EmptyAction | null, suggestions?: readonly { label: string, run?: () => unknown, icon?: IconSpec }[] }} EmptyContent */
/**
 * How a collection shows one item.
 * @template T
 * @typedef {object} CollectionCard
 * @property {string} [title]
 * @property {string} [subtitle]
 * @property {IconSpec} [icon]
 * @property {{ text: string, tone?: string } | null} [badge]
 * @property {readonly string[]} [tags]
 * @property {Child} [meta]
 * @property {TimeValue | null} [at]
 * @property {boolean} [external]
 * @property {{ label?: string, ariaLabel?: string, title?: string, icon?: string, dataset?: Record<string, string>, run?(item: T, event: MouseEvent): unknown }} [action]
 */
/** @typedef {{ title?: string, detail?: string, retry?: () => unknown }} CollectionError */
/** @typedef {{ value: string, label: string, detail?: string, why?: string, source?: string, icon?: IconSpec }} Suggestion */
/** What a provider may answer with: plain strings or partial suggestions. @typedef {string | { value?: unknown, label?: string, detail?: string, why?: string }} SuggestionLike */
/** @typedef {{ value: string, field: string, label?: string, context: Record<string, unknown>, kind: string, options: string[] }} SuggestQuery */
/** @typedef {readonly SuggestionLike[] | null | undefined | void} SuggestAnswer */
/** @typedef {((query: SuggestQuery) => SuggestAnswer | Promise<SuggestAnswer>) & { manual?: undefined }} SuggestFunction */
/**
 * A provider object; a `manual` one (the agent) runs only when the person asks.
 * @typedef {object} SuggestObject
 * @property {(query: SuggestQuery, options?: { signal?: AbortSignal }) => SuggestAnswer | Promise<SuggestAnswer>} suggest
 * @property {boolean} [manual]
 * @property {boolean} [available]
 * @property {string} [label]
 * @property {(listener: () => void) => (() => unknown)} [subscribe]
 */
/** @typedef {SuggestFunction | SuggestObject} SuggestProvider */
/** @typedef {string | { value?: string, label?: string, icon?: IconSpec }} ChoiceOption */
/** A parsed line of an agent's reply. @typedef {{ value: string, label?: string, why?: string }} ParsedSuggestion */
/**
 * The page session as `createAgentSuggestions` uses it.
 * @typedef {object} AgentSession
 * @property {AbortSignal} [signal]
 * @property {{ readonly publicKey?: string } | null} [identity]
 * @property {import('@tendriller/core/presence').PagePresence | null} [presence]
 * @property {(listener: () => void) => () => unknown} [onStatus]
 * @property {(listener: () => void) => () => unknown} [onChange]
 * @property {{ subscribe?(options: import('@tendriller/core/signals').SignalSubscribeOptions): AsyncIterable<{ readonly payload: unknown }> }} [signals]
 * @property {(name: string, input: unknown) => unknown} query
 * @property {(name: string, input: unknown, options: { operationId: string }) => Promise<unknown>} [command]
 */
/**
 * The parts of a JSON Schema that `renderValue` and `fieldsFromSchema` read.
 * @typedef {{ 'x-unit'?: string } & ValueSchemaFields} ValueSchema
 */
/**
 * @typedef {object} ValueSchemaFields
 * @property {string} [type]
 * @property {string} [title]
 * @property {string} [description]
 * @property {string} [format]
 * @property {string} [unit]
 * @property {string} [currency]
 * @property {readonly unknown[]} [enum]
 * @property {readonly string[]} [enumLabels]
 * @property {Record<string, ValueSchema>} [properties]
 * @property {ValueSchema} [items]
 * @property {readonly string[]} [required]
 * @property {number} [minimum]
 * @property {number} [maximum]
 * @property {number} [multipleOf]
 * @property {number} [maxLength]
 * @property {string} [pattern]
 */
/** The values of a form, by field name. @typedef {Record<string, unknown>} FieldValues */
/**
 * One field of `mountFieldEditor`.
 * @typedef {object} Field
 * @property {string} name
 * @property {string} label
 * @property {'text' | 'multiline' | 'number' | 'date' | 'datetime' | 'choice' | 'toggle' | 'tags'} [type]
 * @property {string} [hint]
 * @property {string} [help]
 * @property {boolean} [required]
 * @property {string} [requiredMessage]
 * @property {string} [placeholder]
 * @property {string} [unit]
 * @property {number} [min]
 * @property {number} [max]
 * @property {number} [step]
 * @property {number} [maxlength]
 * @property {string} [pattern]
 * @property {string} [patternMessage]
 * @property {readonly ChoiceOption[]} [options]
 * @property {readonly SuggestProvider[]} [suggest]
 * @property {string | number | boolean | readonly string[] | ((values: FieldValues) => unknown)} [prefill]
 * @property {(value: unknown, values: FieldValues) => string | null | undefined} [validate]
 * @property {boolean} [agent] `false` keeps the agent's suggestions off this field.
 * @property {number} [agentWant]
 */
/**
 * @typedef {object} FieldControl
 * @property {Element} [input]
 * @property {(message: string | null) => void} [setError]
 * @property {HTMLElement} [element]
 * @property {() => void} focus
 * @property {(value: unknown) => void} set
 * @property {() => void} clear
 * @property {() => string | null} check
 * @property {(message: string | null) => void} setErr
 */

export { accentPalette, contrastRatio, el, useStyle };

// ───────────────────────────────────────────────────────────── component CSS (tokens live in foundation.mjs)
const componentCss = () => `
.ds-icon{width:1.1em;height:1.1em;flex:none;display:inline-block;vertical-align:-.16em;stroke:currentColor;fill:none;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.ds-muted{color:var(--ds-muted)}.ds-mono{font-family:var(--ds-mono);font-size:.86em}
/* Buttons */
.ds-btn{display:inline-flex;align-items:center;justify-content:center;gap:.45rem;min-height:var(--ds-tap);min-width:var(--ds-tap);padding:.48rem 1rem;border:0;border-radius:var(--ds-r-sm);background-color:var(--ds-accent);background-image:linear-gradient(180deg,rgba(255,255,255,.09),transparent 65%);color:var(--ds-on-accent);font:inherit;font-size:.9rem;font-weight:600;line-height:1.2;letter-spacing:-.008em;cursor:pointer;text-decoration:none;white-space:nowrap;box-shadow:0 1px 2px color-mix(in srgb,var(--ds-accent) 34%,transparent),0 4px 12px -6px color-mix(in srgb,var(--ds-accent) 55%,transparent),inset 0 1px 0 rgba(255,255,255,.16);transition:background-color .15s,box-shadow .15s,color .15s,transform .1s var(--ds-ease)}
.ds-btn:hover{background-color:var(--ds-accent-hover);transform:translateY(-.5px);box-shadow:0 2px 5px color-mix(in srgb,var(--ds-accent) 36%,transparent),0 8px 18px -8px color-mix(in srgb,var(--ds-accent) 62%,transparent),inset 0 1px 0 rgba(255,255,255,.18)}.ds-btn:active{transform:translateY(0) scale(.985)}.ds-btn:disabled{opacity:.5;cursor:default;transform:none;box-shadow:none}
.ds-btn.cta{padding-inline:1.3rem;font-weight:660;box-shadow:0 1px 2px color-mix(in srgb,var(--ds-accent) 40%,transparent),0 10px 24px -8px color-mix(in srgb,var(--ds-accent) 68%,transparent),inset 0 1px 0 rgba(255,255,255,.2)}
.ds-btn.secondary{background-color:var(--ds-surface);background-image:none;color:var(--ds-ink);box-shadow:inset 0 0 0 1px var(--ds-line-strong),var(--ds-sheen),var(--ds-shadow-sm)}
.ds-btn.secondary:hover{background-color:var(--ds-surface-2);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ds-accent) 38%,var(--ds-line-strong)),var(--ds-shadow-sm)}
.ds-btn.ghost{background-color:transparent;background-image:none;color:var(--ds-muted);box-shadow:none}.ds-btn.ghost:hover{background-color:var(--ds-surface-2);color:var(--ds-ink);transform:none;box-shadow:none}
.ds-btn.danger{background-color:var(--ds-danger-soft);background-image:none;color:var(--ds-danger);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ds-danger) 24%,transparent)}
.ds-btn.danger:hover{background-color:var(--ds-danger);color:#fff;box-shadow:0 4px 14px -5px color-mix(in srgb,var(--ds-danger) 55%,transparent)}
.ds-btn.sm{min-height:2.05rem;padding:.28rem .72rem;font-size:.84rem;border-radius:var(--ds-r-xs)}
.ds-btn.round{padding:0;width:var(--ds-tap);border-radius:999px}
/* Inputs */
.ds-input{display:block;width:100%;min-height:var(--ds-tap);padding:.55rem .82rem;border:1px solid var(--ds-line-strong);border-radius:var(--ds-r-sm);background:var(--ds-surface);color:var(--ds-ink);font:inherit;line-height:1.45;box-shadow:inset 0 1px 2px rgba(20,21,23,.04),var(--ds-shadow-sm);transition:border-color .15s,box-shadow .15s,background .15s}
.ds-input::placeholder{color:var(--ds-faint);opacity:1}
.ds-input:hover{border-color:color-mix(in srgb,var(--ds-accent) 36%,var(--ds-line-strong))}
.ds-input:focus,.ds-input:focus-visible{outline:none;border-color:var(--ds-accent);box-shadow:0 0 0 3px var(--ds-ring)}
.ds-input[aria-invalid=true]{border-color:var(--ds-danger)}.ds-input[aria-invalid=true]:focus{box-shadow:0 0 0 3px color-mix(in srgb,var(--ds-danger) 22%,transparent)}
textarea.ds-input{resize:vertical;min-height:5.5rem;field-sizing:content;max-height:24rem}
select.ds-input{appearance:none;cursor:pointer;padding-right:2.3rem;background-image:linear-gradient(45deg,transparent 50%,var(--ds-muted) 50%),linear-gradient(135deg,var(--ds-muted) 50%,transparent 50%);background-position:calc(100% - 1.15rem) 52%,calc(100% - .8rem) 52%;background-size:.34rem .34rem;background-repeat:no-repeat}
input.ds-input[type=search]{appearance:none}input.ds-input[type=search]::-webkit-search-cancel-button{display:none}
input.ds-input[type=number]{-moz-appearance:textfield}input.ds-input[type=number]::-webkit-inner-spin-button{display:none}
.ds-check{appearance:none;flex:none;display:inline-grid;place-content:center;width:1.18rem;height:1.18rem;margin:0;border:1.5px solid var(--ds-line-strong);border-radius:6px;background:var(--ds-surface);cursor:pointer;vertical-align:-.2em;transition:background .14s,border-color .14s,box-shadow .14s}
.ds-check:hover{border-color:var(--ds-accent)}
.ds-check::before{content:"";width:.64rem;height:.64rem;background:var(--ds-on-accent);clip-path:polygon(14% 44%,0 65%,50% 100%,100% 16%,80% 0%,43% 62%);transform:scale(0);transition:transform .14s cubic-bezier(.3,1.6,.6,1)}
.ds-check:checked{background:var(--ds-accent);border-color:var(--ds-accent)}.ds-check:checked::before{transform:scale(1)}
.ds-switch{appearance:none;flex:none;position:relative;width:2.55rem;height:1.48rem;margin:0;border:0;border-radius:999px;background:var(--ds-surface-3);box-shadow:inset 0 1px 2px rgba(0,0,0,.12);cursor:pointer;transition:background .18s,box-shadow .18s}
.ds-switch::before{content:"";position:absolute;top:3px;left:3px;width:calc(1.48rem - 6px);height:calc(1.48rem - 6px);border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.24),0 0 0 .5px rgba(0,0,0,.06);transition:transform .2s var(--ds-ease)}
.ds-switch:checked{background:var(--ds-accent);box-shadow:inset 0 1px 2px rgba(0,0,0,.14)}.ds-switch:checked::before{transform:translateX(1.07rem)}
.ds-switch-row{display:flex;align-items:center;justify-content:space-between;gap:1rem;min-height:var(--ds-tap);cursor:pointer}
/* Segmented choice */
.ds-seg{display:inline-flex;flex-wrap:wrap;gap:2px;padding:3px;border-radius:calc(var(--ds-r-sm) + 2px);background:var(--ds-surface-2);box-shadow:inset 0 0 0 1px var(--ds-line);max-width:100%}
.ds-seg label,.ds-seg button{position:relative;display:inline-flex;align-items:center;gap:.4rem;min-height:calc(var(--ds-tap) - 6px);padding:.3rem .82rem;border:0;border-radius:calc(var(--ds-r-sm) - 2px);background:transparent;font:inherit;font-size:.87rem;font-weight:560;color:var(--ds-muted);cursor:pointer;white-space:nowrap;transition:background .15s,color .15s,box-shadow .15s}
.ds-seg label:hover,.ds-seg button:hover{color:var(--ds-ink)}
.ds-seg input{position:absolute;opacity:0;inset:0;margin:0;cursor:pointer}
.ds-seg label:has(input:checked),.ds-seg button[aria-selected=true],.ds-seg button[aria-pressed=true]{background:var(--ds-surface);color:var(--ds-ink);font-weight:610;box-shadow:var(--ds-shadow-sm),0 0 0 1px color-mix(in srgb,var(--ds-line-strong) 55%,transparent)}
.ds-seg label:has(input:focus-visible),.ds-seg button:focus-visible{outline:2px solid var(--ds-accent);outline-offset:1px}
/* Cards, sections */
.ds-card{background:var(--ds-surface);border:1px solid var(--ds-line);border-radius:var(--ds-r-lg);padding:clamp(1.05rem,2.5vw,1.4rem);box-shadow:var(--ds-sheen),var(--ds-shadow-sm);min-width:0}
.ds-card .ds-card{background:var(--ds-surface-2);border-color:color-mix(in srgb,var(--ds-line) 75%,transparent);box-shadow:none;padding:1rem;border-radius:var(--ds-r)}
.ds-section-head{display:flex;align-items:flex-end;justify-content:space-between;gap:.75rem;flex-wrap:wrap;margin:0 0 .9rem}
.ds-section-head h2{margin:0;font-size:1.08rem;font-weight:670;letter-spacing:-.02em}.ds-section-head p{margin:.18rem 0 0;color:var(--ds-muted);font-size:.88rem}
.ds-eyebrow{font-size:.73rem;font-weight:680;letter-spacing:.085em;text-transform:uppercase;color:var(--ds-accent)}
/* Chips + badges */
.ds-chips{display:flex;flex-wrap:wrap;gap:.4rem;min-width:0}.ds-chips.scroll{flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none;padding:3px;margin:-3px}
.ds-chip{display:inline-flex;align-items:center;gap:.38rem;flex:none;max-width:100%;min-height:1.95rem;padding:.2rem .75rem;border:0;border-radius:999px;background:var(--ds-surface-2);color:var(--ds-ink);font:inherit;font-size:.84rem;font-weight:560;line-height:1.25;text-decoration:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
button.ds-chip,a.ds-chip{cursor:pointer;min-height:max(1.95rem,calc(var(--ds-tap) - 7px));background:var(--ds-surface);box-shadow:inset 0 0 0 1px var(--ds-line-strong),var(--ds-shadow-sm);transition:background .14s,box-shadow .14s,color .14s,transform .1s var(--ds-ease)}
button.ds-chip:hover,a.ds-chip:hover{background:var(--ds-surface-2);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ds-accent) 42%,var(--ds-line-strong)),var(--ds-shadow-sm)}
.ds-chip[aria-pressed=true]{background:var(--ds-accent);box-shadow:0 2px 8px -3px color-mix(in srgb,var(--ds-accent) 55%,transparent),inset 0 1px 0 rgba(255,255,255,.14);color:var(--ds-on-accent)}
.ds-chip[aria-pressed=true]:hover{background:var(--ds-accent-hover);box-shadow:0 3px 10px -3px color-mix(in srgb,var(--ds-accent) 62%,transparent)}
.ds-chip>span{min-width:0;overflow:hidden;text-overflow:ellipsis}.ds-chip .ds-count{font-size:.73rem;font-weight:620;color:var(--ds-muted);font-variant-numeric:tabular-nums}
.ds-chip[aria-pressed=true] .ds-count{color:inherit;box-shadow:inset 0 0 0 1px color-mix(in srgb,currentColor 32%,transparent);padding:.05rem .38rem;border-radius:999px;margin-right:-.18rem}
.ds-chip.tag{min-height:1.5rem;padding:.08rem .58rem;font-size:.77rem;font-weight:530;color:var(--ds-muted);border-radius:999px;box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ds-line) 70%,transparent)}
.ds-chip.suggest{background:var(--ds-accent-soft);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ds-accent) 32%,transparent);color:var(--ds-accent-ink)}
.ds-chip.suggest:hover{background:color-mix(in srgb,var(--ds-accent) 16%,var(--ds-surface))}.ds-chip.suggest .ds-spark{color:var(--ds-accent)}
.ds-chip .ds-x{display:inline-grid;place-items:center;width:1.25rem;height:1.25rem;margin:-.1rem -.4rem -.1rem 0;border:0;border-radius:50%;background:transparent;color:inherit;cursor:pointer;font:inherit;opacity:.75}
.ds-chip .ds-x:hover{background:var(--ds-surface-3);opacity:1}
.ds-badge{display:inline-flex;align-items:center;gap:.35rem;padding:.15rem .58rem;border-radius:999px;font-size:.75rem;font-weight:600;line-height:1.35;white-space:nowrap;background:var(--ds-surface-2);color:var(--ds-muted);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ds-line-strong) 55%,transparent)}
.ds-badge::before{content:"";width:.4rem;height:.4rem;border-radius:50%;background:currentColor}
.ds-badge.plain::before{display:none}
.ds-badge.ok{background:var(--ds-ok-soft);color:var(--ds-ok);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ds-ok) 18%,transparent)}.ds-badge.warn{background:var(--ds-warn-soft);color:var(--ds-warn);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ds-warn) 22%,transparent)}
.ds-badge.danger{background:var(--ds-danger-soft);color:var(--ds-danger);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ds-danger) 20%,transparent)}.ds-badge.info{background:var(--ds-info-soft);color:var(--ds-info);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ds-info) 18%,transparent)}
.ds-badge.accent{background:var(--ds-accent-soft);color:var(--ds-accent-ink);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ds-accent) 20%,transparent)}
.ds-badge.busy::before{animation:ds-pulse 1.2s ease-in-out infinite}
@keyframes ds-pulse{50%{opacity:.25;transform:scale(.7)}}
/* Identity */
.ds-avatar{--h:240;display:inline-grid;place-items:center;flex:none;width:1.6rem;height:1.6rem;border-radius:50%;background:hsl(var(--h) 70% 92%);color:hsl(var(--h) 45% 30%);font-size:.68rem;font-weight:650;letter-spacing:-.01em;text-transform:uppercase;box-shadow:0 0 0 2px var(--ds-surface)}
:root[data-theme=dark] .ds-avatar{background:hsl(var(--h) 28% 24%);color:hsl(var(--h) 80% 86%)}
@media(prefers-color-scheme:dark){:root:not([data-theme=light]) .ds-avatar{background:hsl(var(--h) 28% 24%);color:hsl(var(--h) 80% 86%)}}
.ds-avatar.lg{width:2.3rem;height:2.3rem;font-size:.85rem}.ds-avatar.agent{border-radius:28%}
.ds-identity{display:inline-flex;align-items:center;gap:.4rem;max-width:100%;padding:.12rem .62rem .12rem .14rem;border-radius:999px;background:var(--ds-surface-2);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ds-line) 70%,transparent);font-size:.85rem;font-weight:550;color:var(--ds-ink);vertical-align:middle;min-width:0}
.ds-identity>span:last-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ds-identity .ds-you{color:var(--ds-muted);font-weight:450}
.ds-hash{--h:240;display:inline-flex;align-items:center;gap:.4rem;max-width:100%;min-height:1.75rem;padding:.1rem .55rem;border:0;border-radius:var(--ds-r-xs);background:var(--ds-surface-2);box-shadow:inset 0 0 0 1px var(--ds-line);color:var(--ds-ink);font:500 .8rem/1.2 var(--ds-mono);cursor:pointer;vertical-align:middle;transition:background .14s,box-shadow .14s}
.ds-hash::before{content:"";width:.5rem;height:.5rem;border-radius:2px;background:hsl(var(--h) 65% 55%)}
.ds-hash:hover{background:var(--ds-surface-3);box-shadow:inset 0 0 0 1px var(--ds-line-strong)}
/* App shell */
.ds-shell{min-height:100dvh;display:flex;flex-direction:column}
.ds-appbar{position:sticky;top:0;z-index:20;display:flex;align-items:center;gap:.8rem;padding:.65rem clamp(.85rem,3vw,1.5rem);padding-top:calc(.65rem + env(safe-area-inset-top));background:var(--ds-glass);backdrop-filter:saturate(1.5) blur(16px);-webkit-backdrop-filter:saturate(1.5) blur(16px);border-bottom:1px solid color-mix(in srgb,var(--ds-line) 85%,transparent)}
.ds-appicon{display:grid;place-items:center;flex:none;width:2.35rem;height:2.35rem;border-radius:11px;background:linear-gradient(155deg,color-mix(in srgb,var(--ds-accent) 82%,#fff),var(--ds-accent));color:var(--ds-on-accent);font-size:1.15rem;box-shadow:inset 0 1px 0 rgba(255,255,255,.24),0 4px 12px -4px color-mix(in srgb,var(--ds-accent) 45%,transparent)}
.ds-appicon .ds-icon{width:1.25rem;height:1.25rem}
.ds-apptitle{min-width:0;flex:1}.ds-apptitle h1{margin:0;font-size:1.04rem;font-weight:680;letter-spacing:-.02em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ds-apptitle p{margin:0;font-size:.82rem;color:var(--ds-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ds-appactions{display:flex;align-items:center;gap:.4rem;flex:none}.ds-appactions>.ds-more{color:var(--ds-ink)}.ds-more .ds-icon{stroke-width:3.2;width:1.25em;height:1.25em}
.ds-main{flex:1;width:100%;max-width:70rem;margin:0 auto;padding:clamp(1.15rem,3vw,2rem) clamp(.85rem,3vw,1.5rem) 4rem;container-type:inline-size;min-width:0}
.ds-sync{display:inline-flex;align-items:center;gap:.45rem;min-height:2.05rem;padding:.2rem .75rem .2rem .62rem;border:0;border-radius:999px;background:var(--ds-surface);box-shadow:inset 0 0 0 1px var(--ds-line),var(--ds-shadow-sm);color:var(--ds-muted);font:inherit;font-size:.8rem;font-weight:560;cursor:pointer;white-space:nowrap;transition:background .14s,box-shadow .14s,color .14s}
.ds-sync:hover{background:var(--ds-surface-2);box-shadow:inset 0 0 0 1px var(--ds-line-strong),var(--ds-shadow-sm);color:var(--ds-ink)}
.ds-sync i{width:.5rem;height:.5rem;border-radius:50%;background:var(--ds-ok);box-shadow:0 0 0 3px color-mix(in srgb,var(--ds-ok) 18%,transparent)}
.ds-sync[data-kind=syncing] i,.ds-sync[data-kind=saved] i{background:var(--ds-info);animation:ds-pulse 1.4s ease-in-out infinite}
.ds-sync[data-kind=offline] i{background:var(--ds-warn);box-shadow:0 0 0 3px color-mix(in srgb,var(--ds-warn) 20%,transparent)}
.ds-sync[data-kind=joining] i{background:var(--ds-accent)}.ds-sync[data-kind=attention] i{background:var(--ds-danger)}
@container (max-width:30rem){.ds-hide-narrow{display:none!important}}
@media(max-width:560px){.ds-sync span{display:none}.ds-sync{padding:.2rem;width:2rem;justify-content:center}.ds-apptitle p{display:none}}
/* Menus and popovers (top layer) */
.ds-menu,.ds-pop{position:fixed;inset:auto;margin:0;padding:.3rem;border:1px solid var(--ds-line);border-radius:var(--ds-r);background:var(--ds-surface);color:var(--ds-ink);box-shadow:var(--ds-shadow-lg);font:14.5px/1.45 var(--ds-font)}
.ds-menu{min-width:14rem;max-width:min(22rem,calc(100vw - 1rem))}
.ds-menu:popover-open,.ds-pop:popover-open{animation:ds-pop .14s var(--ds-ease)}
@keyframes ds-pop{from{opacity:0;transform:translateY(-3px) scale(.985)}}
.ds-menu-label{padding:.5rem .65rem .2rem;font-size:.78rem;font-weight:600;color:var(--ds-faint)}
.ds-menu hr{border:0;border-top:1px solid var(--ds-line);margin:.3rem .2rem}
.ds-menuitem{display:flex;align-items:center;gap:.65rem;width:100%;min-height:calc(var(--ds-tap) - 4px);padding:.35rem .65rem;border:0;border-radius:var(--ds-r-xs);background:transparent;color:var(--ds-ink);font:inherit;font-size:.9rem;font-weight:500;text-align:left;text-decoration:none;cursor:pointer}
.ds-menuitem:hover,.ds-menuitem:focus-visible{background:var(--ds-surface-2);outline:none}
.ds-menuitem .ds-icon{color:var(--ds-muted)}.ds-menuitem small{display:block;color:var(--ds-muted);font-size:.78rem;font-weight:400}
.ds-menuitem.danger,.ds-menuitem.danger .ds-icon{color:var(--ds-danger)}
.ds-pop{max-width:min(20rem,calc(100vw - 1.5rem));padding:.75rem .9rem;font-size:.88rem}
.ds-pop strong{display:block;margin-bottom:.15rem;font-weight:620}.ds-pop p{margin:0;color:var(--ds-muted)}
.ds-help{display:inline-grid;place-items:center;width:1.4rem;height:1.4rem;padding:0;border:0;border-radius:50%;background:transparent;color:var(--ds-faint);cursor:pointer;vertical-align:middle;position:relative}
.ds-help::after{content:"";position:absolute;inset:-.55rem}.ds-help:hover{color:var(--ds-accent);background:var(--ds-accent-soft)}
@media(max-width:640px){.ds-menu{width:auto!important;left:.5rem!important;right:.5rem!important;top:auto!important;bottom:calc(.5rem + env(safe-area-inset-bottom))!important;max-width:none;border-radius:var(--ds-r-lg);padding:.45rem}}
/* Sheet: side panel on desktop, bottom sheet on phone */
dialog.ds-sheet{position:fixed;inset:.5rem .5rem .5rem auto;width:min(34rem,calc(100vw - 1rem));max-width:100vw;height:calc(100dvh - 1rem);max-height:calc(100dvh - 1rem);margin:0;padding:0;border:1px solid var(--ds-line);border-radius:var(--ds-r-lg);background:var(--ds-surface);color:var(--ds-ink);box-shadow:var(--ds-shadow-lg);display:flex;flex-direction:column;overflow:hidden}
dialog.ds-sheet:not([open]){display:none}
dialog.ds-sheet::backdrop{background:var(--ds-backdrop);backdrop-filter:blur(3px)}
dialog.ds-sheet[open]{animation:ds-slide-in .24s var(--ds-ease)}
@keyframes ds-slide-in{from{transform:translateX(2rem);opacity:0}}
.ds-sheet-head{display:flex;align-items:flex-start;gap:.75rem;padding:1.1rem 1.25rem .85rem}
.ds-sheet-head>div{flex:1;min-width:0}.ds-sheet-head h2{margin:0;font-size:1.2rem;overflow-wrap:anywhere;outline:none}
.ds-root .ds-sheet-head h2:focus-visible,.ds-root [tabindex="-1"]:focus-visible{outline:none}
.ds-sheet-head p{margin:.2rem 0 0;color:var(--ds-muted);font-size:.88rem}
.ds-sheet-grip{display:none}
.ds-sheet-body{flex:1;overflow:auto;overscroll-behavior:contain;padding:.35rem 1.25rem 1.5rem;min-width:0;container-type:inline-size}
.ds-sheet-foot{display:flex;flex-wrap:wrap;gap:.5rem;justify-content:flex-end;padding:.75rem 1.25rem calc(.75rem + env(safe-area-inset-bottom));border-top:1px solid var(--ds-line);background:var(--ds-surface)}
.ds-sheet-foot:empty{display:none}
@media(max-width:640px){dialog.ds-sheet{inset:auto 0 0 0;width:100vw;height:auto;max-height:92dvh;border:0;border-radius:20px 20px 0 0}
dialog.ds-sheet[open]{animation:ds-rise .26s var(--ds-ease)}.ds-sheet-grip{display:block;width:2.25rem;height:.28rem;margin:.5rem auto -.3rem;border-radius:9px;background:var(--ds-line-strong)}
.ds-sheet-head{padding:1rem 1rem .75rem}.ds-sheet-body{padding:.25rem 1rem 1.5rem}}
@keyframes ds-rise{from{transform:translateY(3rem);opacity:0}}
/* Collection */
.ds-collection{display:grid;gap:.85rem;min-width:0}
.ds-toolbar{display:flex;gap:.5rem;align-items:center;flex-wrap:wrap}
.ds-search{position:relative;flex:1 1 16rem;min-width:0}
.ds-search>.ds-icon{position:absolute;left:.8rem;top:50%;transform:translateY(-50%);color:var(--ds-faint);pointer-events:none}
.ds-search input{padding-left:2.35rem;padding-right:2.6rem}
.ds-search .ds-kbd{position:absolute;right:.55rem;top:50%;transform:translateY(-50%)}
.ds-search .ds-clear{position:absolute;right:.2rem;top:50%;transform:translateY(-50%)}
.ds-kbd{display:inline-grid;place-items:center;min-width:1.35rem;height:1.35rem;padding:0 .3rem;border:1px solid var(--ds-line);border-radius:5px;font:500 .72rem/1 var(--ds-mono);color:var(--ds-faint);background:var(--ds-surface-2)}
.ds-sort{flex:0 1 auto;width:auto;font-size:.87rem;font-weight:540;min-width:9.5rem}
.ds-count-line{margin:0;font-size:.82rem;color:var(--ds-muted)}
.ds-items{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,16rem),1fr));gap:.65rem;margin:0;padding:0;list-style:none}
.ds-items.list{grid-template-columns:1fr;gap:0;border:1px solid var(--ds-line);border-radius:var(--ds-r);background:var(--ds-surface);overflow:hidden}
.ds-items>li{min-width:0;display:grid;position:relative}
.ds-items.list>li+li{border-top:1px solid var(--ds-line)}
.ds-items>li.has-action .ds-item{padding-right:2.9rem}
.ds-item-action{position:absolute;top:.5rem;right:.5rem;z-index:2}
.ds-root a.ds-item,.ds-item{position:relative;display:grid;grid-template-columns:auto 1fr;align-content:start;column-gap:.82rem;row-gap:.14rem;padding:.95rem 1.05rem;border:1px solid var(--ds-line);border-radius:var(--ds-r);background:var(--ds-surface);color:var(--ds-ink);text-decoration:none;box-shadow:var(--ds-sheen),var(--ds-shadow-sm);transition:transform .16s var(--ds-ease),box-shadow .18s var(--ds-ease),border-color .16s,background .16s;min-width:0}
.ds-item:hover{transform:translateY(-1.5px);border-color:color-mix(in srgb,var(--ds-accent) 34%,var(--ds-line-strong));box-shadow:var(--ds-sheen),var(--ds-shadow)}
.ds-item:active{transform:translateY(0)}
.ds-items.list .ds-item{border:0;border-radius:0;box-shadow:none;padding:.75rem .95rem;transform:none}.ds-items.list .ds-item:hover{background:var(--ds-surface-2);box-shadow:none;transform:none}
.ds-item:focus-visible{outline-offset:-2px}
.ds-item[aria-current=true]{border-color:var(--ds-accent);box-shadow:0 0 0 1px var(--ds-accent),var(--ds-shadow-sm)}
.ds-items.list .ds-item[aria-current=true]{background:var(--ds-accent-soft);box-shadow:inset 3px 0 0 var(--ds-accent)}
.ds-item-icon{grid-row:span 3;display:grid;place-items:center;width:2.4rem;height:2.4rem;border-radius:var(--ds-r-sm);background:var(--ds-accent-soft);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ds-accent) 16%,transparent);color:var(--ds-accent);font-size:1.15rem}
.ds-item-title{font-weight:630;letter-spacing:-.012em;line-height:1.35;overflow-wrap:anywhere;display:flex;gap:.5rem;align-items:baseline;justify-content:space-between}
.ds-item-title>span{min-width:0}
.ds-item-sub{color:var(--ds-muted);font-size:.87rem;line-height:1.45;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.ds-item-meta{display:flex;flex-wrap:wrap;align-items:center;gap:.32rem .5rem;margin-top:.45rem;font-size:.79rem;color:var(--ds-muted);min-width:0}
.ds-items.list .ds-item-icon{width:2.1rem;height:2.1rem;font-size:1rem}
.ds-load-more{justify-self:center}
/* Empty states, skeletons, errors */
.ds-empty{display:grid;justify-items:center;text-align:center;gap:.45rem;padding:2.6rem 1.35rem 2.35rem;border-radius:var(--ds-r-lg);border:1px dashed var(--ds-line-strong);background:radial-gradient(280px 140px at 50% 24%,color-mix(in srgb,var(--ds-accent) 7%,transparent),transparent 72%),var(--ds-surface-2)}
.ds-empty-art{display:grid;place-items:center;width:3.4rem;height:3.4rem;margin-bottom:.5rem;border-radius:16px;background:var(--ds-surface);color:var(--ds-accent);font-size:1.55rem;box-shadow:var(--ds-shadow),inset 0 0 0 1px var(--ds-line)}
.ds-empty-art .ds-icon{width:1.5rem;height:1.5rem}
.ds-empty h3{margin:0;font-size:1rem}.ds-empty p{margin:0;max-width:30rem;color:var(--ds-muted);font-size:.92rem}
.ds-empty .ds-chips{justify-content:center;margin-top:.5rem}
.ds-empty.error .ds-empty-art{color:var(--ds-danger)}
.ds-skel{display:block;border-radius:6px;background:linear-gradient(90deg,var(--ds-surface-2) 0%,var(--ds-surface-3) 50%,var(--ds-surface-2) 100%);background-size:220% 100%;animation:ds-shimmer 1.4s ease-in-out infinite}
@keyframes ds-shimmer{from{background-position:120% 0}to{background-position:-120% 0}}
.ds-skel-card{display:grid;grid-template-columns:auto 1fr;gap:.45rem .75rem;padding:.9rem 1rem;border:1px solid var(--ds-line);border-radius:var(--ds-r);background:var(--ds-surface)}
/* Fields, smart input, suggestions */
.ds-form{display:grid;gap:1.1rem;min-width:0}
.ds-form-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,14rem),1fr));gap:1.1rem}
.ds-field{display:grid;gap:.35rem;min-width:0;align-content:start}
.ds-field-label{display:flex;align-items:center;gap:.35rem;min-height:1.75rem;font-size:.87rem;font-weight:580}
.ds-field-label .ds-optional{font-weight:450;color:var(--ds-faint);font-size:.8rem}
.ds-hint{margin:0;font-size:.82rem;color:var(--ds-muted)}
.ds-error{display:flex;gap:.35rem;align-items:flex-start;margin:0;font-size:.84rem;font-weight:540;color:var(--ds-danger)}
.ds-control{position:relative;display:flex;align-items:stretch;min-width:0}
.ds-control>.ds-input{flex:1;min-width:0}
.ds-control.has-action>.ds-input{padding-right:6.6rem}
.ds-ghost{position:absolute;inset:0;padding:.55rem .8rem;border:1px solid transparent;font:inherit;line-height:1.45;white-space:pre;overflow:hidden;pointer-events:none;color:transparent;display:flex;align-items:center}
.ds-ghost b{font-weight:inherit;color:var(--ds-faint)}
.ds-ghost kbd{margin-left:.5rem;font:500 .68rem/1 var(--ds-mono);color:var(--ds-faint);border:1px solid var(--ds-line);border-radius:4px;padding:.15rem .3rem}
.ds-suggest-btn{position:absolute;right:.3rem;top:.3rem;display:inline-flex;align-items:center;gap:.3rem;min-height:calc(var(--ds-tap) - .6rem);padding:.2rem .65rem;border:0;border-radius:var(--ds-r-xs);background:var(--ds-accent-soft);color:var(--ds-accent-ink);font:inherit;font-size:.8rem;font-weight:580;cursor:pointer}
.ds-field-label .ds-suggest-btn{position:static;margin-left:auto;min-height:1.75rem;padding:.1rem .6rem}
.ds-suggest-btn:hover{background:var(--ds-accent);color:var(--ds-on-accent)}
.ds-suggest-btn[aria-busy=true]{pointer-events:none}.ds-suggest-btn[aria-busy=true] .ds-spark{animation:ds-spin 1s linear infinite}
@keyframes ds-spin{to{transform:rotate(360deg)}}
.ds-spark{display:inline-block;color:var(--ds-accent)}
.ds-listbox{position:absolute;left:0;right:0;top:calc(100% + .3rem);z-index:15;max-height:16.5rem;overflow:auto;margin:0;padding:.3rem;list-style:none;border:1px solid var(--ds-line);border-radius:var(--ds-r);background:var(--ds-surface);box-shadow:var(--ds-shadow-lg);animation:ds-pop .14s var(--ds-ease)}
.ds-option{display:flex;align-items:center;gap:.6rem;min-height:calc(var(--ds-tap) - 4px);padding:.3rem .6rem;border-radius:var(--ds-r-xs);cursor:pointer;font-size:.91rem}
.ds-option[aria-selected=true]{background:var(--ds-surface-2)}
.ds-option mark{background:none;color:inherit;font-weight:650}
.ds-option small{margin-left:auto;color:var(--ds-faint);font-size:.75rem;white-space:nowrap}
.ds-option .ds-icon{color:var(--ds-faint)}
.ds-suggestions{display:flex;flex-wrap:wrap;align-items:center;gap:.375rem;min-width:0}
.ds-suggestions>.ds-suggest-label{font-size:.76rem;font-weight:560;color:var(--ds-faint)}
.ds-stepper{display:flex;align-items:stretch;gap:.35rem}.ds-stepper .ds-input{text-align:center;font-variant-numeric:tabular-nums}
.ds-unit{position:relative;flex:1;min-width:0}.ds-unit .ds-input{padding-right:3.2rem}
.ds-unit>span{position:absolute;right:.8rem;top:50%;transform:translateY(-50%);color:var(--ds-muted);font-size:.87rem;pointer-events:none}
.ds-tags{display:flex;flex-wrap:wrap;gap:.35rem;align-items:center;min-height:var(--ds-tap);padding:.3rem .4rem;border:1px solid var(--ds-line-strong);border-radius:var(--ds-r-sm);background:var(--ds-surface);box-shadow:var(--ds-shadow-sm);cursor:text}
.ds-tags:focus-within{border-color:var(--ds-accent);box-shadow:0 0 0 3px var(--ds-ring)}
.ds-tags .ds-control{flex:1 1 8rem}.ds-tags .ds-input{border:0;box-shadow:none!important;min-height:2rem;padding:.25rem .4rem;background:transparent}
.ds-tags .ds-control.has-action>.ds-input{padding-right:6.6rem}.ds-tags .ds-chip{background:var(--ds-accent-soft);color:var(--ds-accent-ink);box-shadow:none}
.ds-form-actions{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center}
.ds-form-actions .ds-saved{font-size:.82rem;color:var(--ds-muted)}
.ds-composer{position:relative;display:grid;gap:.5rem;padding:.5rem;border:1px solid var(--ds-line-strong);border-radius:var(--ds-r);background:var(--ds-surface);box-shadow:var(--ds-shadow)}
.ds-composer:focus-within{border-color:var(--ds-accent);box-shadow:0 0 0 3px var(--ds-ring),var(--ds-shadow)}
.ds-composer .ds-input{border:0;box-shadow:none!important;padding:.35rem .45rem;min-height:2.6rem;background:transparent}
.ds-composer-row{display:flex;align-items:center;justify-content:space-between;gap:.5rem}
/* Values */
.ds-value{min-width:0;overflow-wrap:anywhere}
.ds-dl{display:grid;grid-template-columns:minmax(7rem,max-content) 1fr;gap:.5rem 1.25rem;margin:0;min-width:0}
.ds-dl>dt{color:var(--ds-muted);font-size:.85rem;font-weight:500;padding-top:.1rem}
.ds-dl>dd{margin:0;min-width:0}
@container (max-width:26rem){.ds-dl{grid-template-columns:1fr;gap:.1rem}.ds-dl>dd{margin-bottom:.6rem}}
.ds-empty-value{color:var(--ds-faint)}
.ds-yes{color:var(--ds-ok);font-weight:600}.ds-num{font-variant-numeric:tabular-nums}
.ds-time{text-decoration:underline dotted transparent;text-underline-offset:3px;cursor:help;transition:text-decoration-color .15s}.ds-time:hover{text-decoration-color:color-mix(in srgb,var(--ds-muted) 65%,transparent)}
.ds-rows{display:grid;gap:.375rem;margin:0;padding:0;list-style:none}
.ds-rows>li{padding:.5rem .75rem;border-radius:var(--ds-r-sm);background:var(--ds-surface-2);min-width:0}
details.ds-dev,details.ds-more{margin-top:1rem;border:1px solid var(--ds-line);border-radius:var(--ds-r-sm);background:var(--ds-surface)}
details.ds-more{margin-top:.25rem;border:0;background:transparent}
details.ds-dev>summary,details.ds-more>summary{display:flex;align-items:center;gap:.45rem;min-height:var(--ds-tap);padding:.35rem .8rem;font-size:.84rem;font-weight:560;color:var(--ds-muted);cursor:pointer;list-style:none}
details.ds-more>summary{padding-inline:0}
details.ds-dev>summary:hover,details.ds-more>summary:hover{color:var(--ds-ink)}
details.ds-dev>summary::-webkit-details-marker,details.ds-more>summary::-webkit-details-marker{display:none}
details.ds-dev>summary::after{content:"";margin-left:auto;width:.4rem;height:.4rem;border:solid currentColor;border-width:0 1.5px 1.5px 0;transform:rotate(45deg);transition:transform .15s}
details.ds-dev[open]>summary::after{transform:rotate(225deg)}
details.ds-dev pre{margin:0;padding:.85rem;max-height:20rem;overflow:auto;border-top:1px solid var(--ds-line);background:var(--ds-surface-2);font:.78rem/1.55 var(--ds-mono);white-space:pre-wrap;overflow-wrap:anywhere;color:var(--ds-ink)}
details.ds-dev .ds-dev-body{padding:0 .8rem .8rem}
.ds-clamp{display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden}
.ds-linkbtn{border:0;padding:0;background:none;color:var(--ds-accent);font:inherit;font-weight:560;cursor:pointer;text-decoration:underline;text-decoration-thickness:1px;text-underline-offset:3px}
/* Feedback */
.ds-toasts{position:fixed;inset:auto 0 calc(1rem + env(safe-area-inset-bottom)) 0;margin:0 auto;padding:0;border:0;background:transparent;display:grid;justify-items:center;gap:.5rem;width:min(28rem,calc(100vw - 1.5rem));overflow:visible;pointer-events:none}
.ds-toast{display:flex;align-items:center;gap:.7rem;width:fit-content;max-width:100%;min-height:2.75rem;padding:.4rem .45rem .4rem .95rem;border-radius:var(--ds-r);background:var(--ds-ink);color:var(--ds-paper);font-size:.88rem;font-weight:520;box-shadow:var(--ds-shadow-lg);pointer-events:auto;animation:ds-toast-in .22s var(--ds-ease)}
.ds-toast>span{flex:1;padding:.2rem 0}
.ds-toast .ds-icon{color:color-mix(in srgb,var(--ds-ok) 70%,var(--ds-paper))}
.ds-toast button{min-height:2.1rem;padding:.25rem .7rem;border:0;border-radius:var(--ds-r-xs);background:color-mix(in srgb,var(--ds-paper) 12%,transparent);color:var(--ds-paper);font:inherit;font-weight:600;cursor:pointer}
.ds-toast button:hover{background:color-mix(in srgb,var(--ds-paper) 22%,transparent)}
.ds-toast.danger .ds-icon{color:color-mix(in srgb,var(--ds-danger) 70%,var(--ds-paper))}
.ds-toast.leaving{opacity:0;transform:translateY(.5rem);transition:opacity .18s,transform .18s}
@keyframes ds-toast-in{from{opacity:0;transform:translateY(.75rem) scale(.98)}}
.ds-confirm{display:inline-flex;flex-wrap:wrap;align-items:center;gap:.5rem;padding:.3rem .35rem .3rem .8rem;border-radius:var(--ds-r-sm);background:var(--ds-danger-soft);color:var(--ds-ink);font-size:.88rem;font-weight:540;animation:ds-pop .14s var(--ds-ease)}
.ds-confirm.neutral{background:var(--ds-surface-2)}
.ds-progress{display:grid;gap:.35rem;min-width:0}
.ds-progress-top{display:flex;justify-content:space-between;gap:.5rem;font-size:.83rem;color:var(--ds-muted)}
.ds-progress-top b{color:var(--ds-ink);font-weight:600}
.ds-bar{height:.375rem;border-radius:999px;background:var(--ds-surface-3);overflow:hidden}
.ds-bar>i{display:block;height:100%;width:var(--v,0%);border-radius:inherit;background:var(--ds-accent);transition:width .4s var(--ds-ease)}
.ds-bar.indeterminate>i{width:35%;animation:ds-indet 1.3s ease-in-out infinite}
@keyframes ds-indet{from{transform:translateX(-100%)}to{transform:translateX(300%)}}
.ds-ring{position:relative;display:inline-grid;place-items:center;flex:none}
.ds-ring svg{transform:rotate(-90deg)}.ds-ring circle{fill:none;stroke-width:4}
.ds-ring .track{stroke:var(--ds-surface-3)}.ds-ring .fill{stroke:var(--ds-accent);stroke-linecap:round;transition:stroke-dashoffset .5s var(--ds-ease)}
.ds-ring b{position:absolute;font-size:.72rem;font-weight:620;font-variant-numeric:tabular-nums}
`;
/** The component stylesheet (every `ds-*` class); the tokens it reads live in foundation's TOKENS_STYLE. */
export const DESIGN_STYLE = /* @__PURE__ */ componentCss();

/**
 * Load the design system. By default the document becomes a design page (`.ds-root`: paper
 * background, font, accent from theme-color). Shared panels mounted into pages with their own
 * look pass `{ page: false }`: only the tokens and component classes load; the page is untouched.
 * Returns `{ setAccent(hex), setTheme(theme), theme, destroy() }`.
 * @param {Document} [doc]
 * @param {{ accent?: string | null, theme?: 'auto' | 'light' | 'dark', page?: boolean }} [options]
 * @returns {ReturnType<typeof adoptTokens>}
 */
export function adoptDesign(doc = document, { accent, theme, page = true } = {}) {
  useStyle('ds-style', DESIGN_STYLE, doc);
  if (!page) return { setAccent() {}, setTheme() {}, get theme() { return doc.documentElement.dataset.theme ?? 'auto'; }, destroy() {} };
  const tokens = adoptTokens(doc, { accent, theme });
  return { ...tokens, get theme() { return tokens.theme; }, destroy() { tokens.destroy(); doc.getElementById('ds-style')?.remove(); } };
}
const ensureDesign = () => { if (typeof document !== 'undefined') useStyle('ds-style', DESIGN_STYLE); };
export { TOKENS_STYLE, ensureDesign };


const ICONS = {
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  close: 'M6 6l12 12M18 6 6 18',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  copy: 'M9 9h10v10H9zM5 15V5h10',
  chevron: 'M9 6l6 6-6 6',
  down: 'M6 9l6 6 6-6',
  plus: 'M12 5v14M5 12h14',
  info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 11v5M12 8h.01',
  undo: 'M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11',
  devices: 'M4 6h12v9H4zM2 19h16M19 9h3v10h-3z',
  branch: 'M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9a9 9 0 0 1-9 9',
  pulse: 'M3 12h4l3-8 4 16 3-8h4',
  download: 'M12 4v11M7 10l5 5 5-5M5 20h14',
  code: 'M8 8l-4 4 4 4M16 8l4 4-4 4M14 5l-4 14',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0',
  inbox: 'M4 13l2.5-8h11L20 13v6H4zM4 13h5l1 2h4l1-2h5',
  alert: 'M12 3 2 20h20L12 3zM12 10v4M12 17h.01',
  cloud: 'M7 18a5 5 0 1 1 .9-9.9A6 6 0 0 1 19 10a4 4 0 0 1-1 8z',
  offline: 'M3 3l18 18M8.5 8.4A5 5 0 0 0 7 18h10.5M19.5 17A4 4 0 0 0 19 10a6 6 0 0 0-8.2-5',
  refresh: 'M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7',
  sun: 'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
  moon: 'M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z',
  phone: 'M8 3h8v18H8zM11 18h2',
  tag: 'M3 12V4h8l9 9-8 8-9-9zM7.5 7.5h.01',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2',
  back: 'M15 6l-6 6 6 6',
  edit: 'M4 20h4L19 9l-4-4L4 16v4zM13 7l4 4',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13',
  shield: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z',
  key: 'M14 10a4 4 0 1 0-1.2 2.8L21 21M17 17l2-2',
  leaf: 'M5 19c0-8 5-14 15-14 0 10-6 15-14 15M5 19l7-7',
  sparkle: 'M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM19 16l.7 1.8L21.5 18.5l-1.8.7L19 21l-.7-1.8-1.8-.7 1.8-.7z',
  list: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
  grid: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  send: 'M4 12l16-8-6 16-2.5-6.5z',
  mic: 'M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3zM5 11a7 7 0 0 0 14 0M12 18v3',
  'mic-off': 'M3 3l18 18M9 9v3a3 3 0 0 0 5.1 2.1M15 10V6a3 3 0 0 0-5.7-1.3M5 11a7 7 0 0 0 11.6 5.3M19 11a7 7 0 0 1-.4 2.3M12 18v3',
  camera: 'M3 7h12v10H3zM15 10.5 21 7v10l-6-3.5',
  'camera-off': 'M3 3l18 18M15 11l6-4v10l-3-2M13 17H3V7h2M9 7h6v4',
  screen: 'M3 5h18v11H3zM8 20h8M12 16v4',
  hangup: 'M3 14.5c5-5 13-5 18 0l-2.5 2.5-3.2-1.6.2-2.4a10 10 0 0 0-7 0l.2 2.4L5.5 17z',
  captions: 'M3 5h18v14H3zM10 10.5a2 2 0 1 0 0 3M17 10.5a2 2 0 1 0 0 3',
  link: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7L11.5 6.8M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1.5-1.5',
  home: 'M3 11 12 3l9 8M5 9.5V20h5v-6h4v6h5V9.5',
  external: 'M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6',
  sliders: 'M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M2 14h4M10 8h4M18 16h4',
  globe: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18',
  settings: 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z',
  sparkles: 'M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM19 16l.7 1.8L21.5 18.5l-1.8.7L19 21l-.7-1.8-1.8-.7 1.8-.7z',
  layers: 'M12 2 22 7 12 12 2 7zM2 17l10 5 10-5M2 12l10 5 10-5',
  logout: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9',
};
/**
 * A 24px stroke icon by name (see ICON_NAMES). Decorative (aria-hidden) unless `label` is given.
 * @param {string} name
 * @param {{ label?: string }} [options]
 */
export function icon(name, { label } = {}) {
  const ns = 'http://www.w3.org/2000/svg', svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('class', 'ds-icon');
  if (label) { svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', label); } else svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path'); path.setAttribute('d', /** @type {Record<string, string>} */ (ICONS)[name] ?? ICONS.info);
  svg.append(path); return svg;
}
export const ICON_NAMES = /* @__PURE__ */ Object.freeze(/* @__PURE__ */ Object.keys(ICONS));
// An icon spec is an icon name, an emoji/short text, or a Node.
const glyph = (/** @type {IconSpec | null | undefined} */ spec) => spec instanceof Node ? spec : /** @type {Record<string, string>} */ (ICONS)[/** @type {string} */ (spec)] ? icon(/** @type {string} */ (spec)) : el('span', { 'aria-hidden': 'true' }, spec ?? '');
const spark = () => el('span.ds-spark', { 'aria-hidden': 'true' }, '✨');
let uid = 0;
const nextId = (/** @type {string} */ prefix) => `${prefix}-${++uid}`;

// ───────────────────────────────────────────────────────────── formatting
/** "Created at" from `createdAt` / `created_at`. */
/** @param {unknown} key */
export function humanize(key) {
  const words = String(key).replace(/^[$_]+/, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : '';
}
/** @type {Intl.RelativeTimeFormat | undefined} */ let RTF; // created on first use
/** @type {Intl.DateTimeFormat | undefined} */ let ABS;
const rtf = () => (RTF ??= new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' }));
const toDate = (/** @type {TimeValue} */ value) => (value instanceof Date ? value : new Date(typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value));
/**
 * "just now", "5 minutes ago", "in 3 days", "yesterday".
 * @param {TimeValue} value
 * @param {number} [now]
 */
export function formatRelative(value, now = Date.now()) {
  const date = toDate(value), diff = (date.getTime() - now) / 1000, abs = Math.abs(diff);
  if (!Number.isFinite(diff)) return '';
  if (abs < 45) return 'just now';
  for (const [unit, size, limit] of /** @type {Array<[Intl.RelativeTimeFormatUnit, number, number]>} */ ([['minute', 60, 3600], ['hour', 3600, 86400], ['day', 86400, 604800], ['week', 604800, 2629800], ['month', 2629800, 31557600], ['year', 31557600, Infinity]])) {
    if (abs < limit) return rtf().format(Math.round(diff / size), unit);
  }
  return '';
}
export const formatAbsolute = (/** @type {TimeValue} */ value) => (ABS ??= new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })).format(toDate(value));
/**
 * Format a number for people: grouping, optional unit, percent, currency or bytes.
 * @param {number} value
 * @param {{ unit?: string, format?: string, currency?: string, maximumFractionDigits?: number }} [options]
 */
export function formatNumber(value, { unit, format, currency, maximumFractionDigits = 2 } = {}) {
  if (format === 'percent') return new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 }).format(value);
  if (format === 'currency') return new Intl.NumberFormat(undefined, { style: 'currency', currency: currency ?? 'USD' }).format(value);
  if (format === 'bytes') {
    const units = ['bytes', 'KB', 'MB', 'GB', 'TB']; let v = value, i = 0;
    while (Math.abs(v) >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: i ? 1 : 0 }).format(v)} ${units[i]}`;
  }
  const text = new Intl.NumberFormat(undefined, { maximumFractionDigits }).format(value);
  return unit ? `${text} ${unit}` : text;
}
/** `a1b2…9f0e` */
export const shortHash = (/** @type {unknown} */ value) => { const s = String(value).replace(/^0x/i, ''); return s.length > 12 ? `${s.slice(0, 4)}…${s.slice(-4)}` : s; };
/** A stable hue (0–359) for an identity or hash, so the same key always has the same colour. */
/** @param {unknown} value */
export function identityHue(value) {
  let h = 2166136261;
  for (const c of String(value)) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return (h >>> 0) % 360;
}

/** @type {Set<HTMLElement>} */ const relNodes = new Set();
/** @type {ReturnType<typeof setInterval> | undefined} */ let relTimer;
/** Re-render every live relative time now (they also refresh every 30 s on their own). */
export function tickRelativeTimes() {
  for (const node of relNodes) {
    if (!node.isConnected) { if (node.dataset.dsSeen) relNodes.delete(node); continue; }
    node.dataset.dsSeen = '1'; node.textContent = formatRelative(Number(node.dataset.at));
  }
  if (!relNodes.size) { clearInterval(relTimer); relTimer = undefined; }
}
/**
 * `<time>` showing relative time, absolute in its tooltip, kept fresh by a shared ticker.
 * @param {TimeValue} value
 * @param {{ prefix?: string }} [options]
 * @returns {HTMLElement}
 */
export function timeAgo(value, { prefix } = {}) {
  const date = toDate(value);
  if (!Number.isFinite(date.getTime())) return el('span.ds-empty-value', '—');
  const node = el('time.ds-time', { datetime: date.toISOString(), title: formatAbsolute(date), dataset: { at: String(date.getTime()) } }, formatRelative(date));
  relNodes.add(node);
  relTimer ??= setInterval(tickRelativeTimes, 30_000);
  return prefix ? el('span', prefix, ' ', node) : node;
}

// ───────────────────────────────────────────────────────────── small parts
/**
 * Status badge. tone: 'ok' | 'warn' | 'danger' | 'info' | 'accent' | 'busy' | 'neutral'.
 * @param {string} text
 */
export function badge(text, tone = 'neutral', { dot = true } = {}) {
  return el(`span.ds-badge.${tone}${dot ? '' : '.plain'}`, text);
}
/**
 * A chip. Pass `onClick` for a button chip, `pressed` for a toggle, `onRemove` for a removable tag.
 * @param {string} label
 * @param {{ onClick?: (event: MouseEvent) => unknown, pressed?: boolean, onRemove?: () => unknown, tone?: string | null, icon?: IconSpec | null, title?: string | null, count?: number | string | null }} [options]
 */
export function chip(label, { onClick, pressed, onRemove, tone, icon: ic, title, count } = {}) {
  const node = el(onClick ? 'button.ds-chip' : 'span.ds-chip', { type: onClick ? 'button' : null, title, onclick: onClick },
    ic ? glyph(ic) : null, el('span', label), count != null ? el('span.ds-count', String(count)) : null);
  if (tone) node.classList.add(tone);
  if (pressed !== undefined) node.setAttribute('aria-pressed', String(Boolean(pressed)));
  if (onRemove) node.append(el('button.ds-x', { type: 'button', 'aria-label': `Remove ${label}`, onclick: event => { event.stopPropagation(); onRemove(); } }, icon('close')));
  return node;
}

/** @type {IdentityResolver | null} */ let identityResolver = null;
/** Hook a roster lookup: `fn(publicKey) => ({ name, kind?: 'person'|'agent'|'device', you? }) | null`. */
/** @param {IdentityResolver | null | undefined} fn */
export function setIdentityResolver(fn) { identityResolver = typeof fn === 'function' ? fn : null; }
/** @returns {Identity | null} */
const lookupIdentity = (/** @type {unknown} */ key, /** @type {Roster | null | undefined} */ roster) => {
  const k = String(key ?? '').toLowerCase();
  const found = identityResolver?.(k);
  if (found) return found;
  const groups = /** @type {{ members?: readonly RosterEntry[], agents?: readonly RosterEntry[] } | null | undefined} */ (roster);
  const list = /** @type {readonly RosterEntry[]} */ (Array.isArray(roster) ? roster : groups?.members ?? groups?.agents ?? []);
  const m = list.find(item => String(item.publicKey ?? item.public_key ?? item.key ?? '').toLowerCase() === k);
  return m ? { name: m.name ?? m.label ?? (m.handle ? '@' + m.handle : undefined), kind: m.kind ?? (m.handle ? 'agent' : 'person') } : null;
};
// Someone anonymous ("Anonymous · 3f2a", helpers/member-names.mjs) shows its alias ("3F"); words
// that start with no letter or digit (a "·") give no initial
const initials = (/** @type {unknown} */ name) => {
  const alias = /^Anonymous · ([0-9a-f]{2})/iu.exec(String(name));
  if (alias) return alias[1].toUpperCase();
  return String(name).replace(/^@/, '').split(/[\s._-]+/).filter(w => /^[\p{L}\p{N}]/u.test(w)).slice(0, 2).map(w => w[0]).join('') || '?';
};
/**
 * Coloured avatar. `key` picks the colour; `name` the initials.
 * @param {unknown} key
 * @param {{ name?: string, kind?: string, size?: 'lg' }} [options]
 */
export function avatar(key, { name, kind, size } = {}) {
  const node = el(`span.ds-avatar${size === 'lg' ? '.lg' : ''}${kind === 'agent' ? '.agent' : ''}`, { 'aria-hidden': 'true' }, kind === 'agent' && !name ? '✦' : initials(name ?? '?'));
  node.style.setProperty('--h', String(identityHue(key ?? name)));
  return node;
}
/**
 * Friendly identity for a public key: name when known (roster/resolver), coloured avatar always.
 * @param {unknown} key
 * @param {{ name?: string, kind?: string, you?: boolean, roster?: Roster | null }} [options]
 */
export function identityChip(key, { name, kind, you, roster } = {}) {
  const found = lookupIdentity(key, roster) ?? /** @type {Identity} */ ({});
  // Someone with no name on this page is anonymous: a short alias of its key (helpers/member-names.mjs)
  const label = name ?? found.name ?? anonymousLabel(typeof key === 'string' ? key : null);
  const k = kind ?? found.kind;
  return el('span.ds-identity', { title: k === 'agent' ? `${label} · agent` : label },
    avatar(key, { name: label, kind: k }), el('span', label, (you ?? found.you) ? el('span.ds-you', ' (you)') : null));
}

async function writeClipboard(/** @type {string} */ text) {
  try { await navigator.clipboard.writeText(text); return true; } catch {
    const area = el('textarea', { value: text, style: 'position:fixed;opacity:0' }); document.body.append(area); area.select();
    let ok = false; try { ok = document.execCommand('copy'); } catch { /* unsupported */ }
    area.remove(); return ok;
  }
}
/**
 * A copy button. `value` may be a string or a function returning one.
 * @param {unknown} value
 */
export function copyButton(value, { label = 'Copy', copied = 'Copied', className = 'ds-btn secondary sm' } = {}) {
  const text = el('span', label);
  const node = el('button', { type: 'button', class: className }, icon('copy'), text);
  node.addEventListener('click', async () => {
    const ok = await writeClipboard(typeof value === 'function' ? value() : String(value));
    text.textContent = ok ? copied : 'Copy failed';
    // The button always starts with its icon.
    /** @type {ChildNode} */ (node.firstChild).replaceWith(icon(ok ? 'check' : 'alert'));
    setTimeout(() => { text.textContent = label; /** @type {ChildNode} */ (node.firstChild).replaceWith(icon('copy')); }, 1600);
  });
  return node;
}
/**
 * A shortened hash/key with an identity colour; click copies the full value.
 * @param {unknown} value
 */
export function hashChip(value) {
  const full = String(value);
  const node = el('button.ds-hash', { type: 'button', title: 'Copy full value', 'aria-label': `Copy ${shortHash(full)}`,
    onclick: async () => { if (await writeClipboard(full)) toast('Copied to clipboard', { icon: 'check', duration: 2000 }); } }, shortHash(full));
  node.style.setProperty('--h', String(identityHue(full)));
  return node;
}
/**
 * Skeleton placeholder: `skeleton({ lines: 3 })`, `skeleton({ width: '40%', height: '1rem' })`.
 * @param {{ lines?: number, width?: string, height?: string, card?: boolean }} [options]
 */
export function skeleton({ lines = 1, width, height = '.85rem', card = false } = {}) {
  if (card) {
    return el('div.ds-skel-card', { 'aria-hidden': 'true' }, el('span.ds-skel', { style: 'width:2.5rem;height:2.5rem;border-radius:12px;grid-row:span 3' }),
      el('span.ds-skel', { style: 'width:62%;height:1rem' }), el('span.ds-skel', { style: 'width:88%;height:.8rem' }), el('span.ds-skel', { style: 'width:40%;height:.8rem' }));
  }
  const wrap = el('div', { 'aria-hidden': 'true', style: 'display:grid;gap:.5rem' });
  for (let i = 0; i < lines; i++) wrap.append(el('span.ds-skel', { style: `height:${height};width:${width ?? (i === lines - 1 && lines > 1 ? '60%' : '100%')}` }));
  return wrap;
}
/**
 * Linear progress. `value` 0–1, or null for indeterminate. Returns `{ element, update(value, label?) }`.
 * @param {Element | null | undefined} container
 * @param {{ value?: number | null, label?: string, detail?: string }} [options]
 */
export function mountProgressBar(container, { value = null, label, detail } = {}) {
  const fill = el('i'), bar = el('div.ds-bar', fill), name = el('b', label ?? ''), right = el('span');
  const node = el('div.ds-progress', { role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100 }, el('div.ds-progress-top', name, right), bar);
  const update = (/** @type {number | null} */ v, text = label) => {
    name.textContent = text ?? ''; node.setAttribute('aria-label', text ?? 'Progress');
    bar.classList.toggle('indeterminate', v == null);
    if (v == null) { node.removeAttribute('aria-valuenow'); right.textContent = detail ?? ''; return; }
    const pct = Math.round(Math.max(0, Math.min(1, v)) * 100);
    fill.style.setProperty('--v', pct + '%'); node.setAttribute('aria-valuenow', String(pct)); right.textContent = detail ?? `${pct}%`;
  };
  update(value); container?.append(node);
  return { element: node, update, destroy: () => node.remove() };
}
/**
 * Circular progress. Returns `{ element, update(value) }`.
 * @param {Element | null | undefined} container
 * @param {{ value?: number, size?: number, label?: string }} [options]
 */
export function mountProgressRing(container, { value = 0, size = 44, label = 'Progress' } = {}) {
  const ns = 'http://www.w3.org/2000/svg', r = (size - 6) / 2, c = 2 * Math.PI * r;
  const svg = document.createElementNS(ns, 'svg'); svg.setAttribute('width', String(size)); svg.setAttribute('height', String(size));
  const circle = (/** @type {string} */ cls) => { const n = document.createElementNS(ns, 'circle'); n.setAttribute('class', cls); n.setAttribute('cx', String(size / 2)); n.setAttribute('cy', String(size / 2)); n.setAttribute('r', String(r)); return n; };
  const fill = circle('fill'); fill.setAttribute('stroke-dasharray', String(c)); svg.append(circle('track'), fill);
  const text = el('b'), node = el('span.ds-ring', { role: 'progressbar', 'aria-label': label, 'aria-valuemin': 0, 'aria-valuemax': 100 }, svg, text);
  const update = (/** @type {number} */ v) => { const pct = Math.round(Math.max(0, Math.min(1, v)) * 100); fill.setAttribute('stroke-dashoffset', String(c * (1 - pct / 100))); text.textContent = pct + '%'; node.setAttribute('aria-valuenow', String(pct)); };
  update(value); container?.append(node);
  return { element: node, update, destroy: () => node.remove() };
}

// Popover positioning (top layer, so it floats above dialogs too).
const supportsPopover = () => typeof HTMLElement !== 'undefined' && 'popover' in HTMLElement.prototype;
function place(/** @type {HTMLElement} */ pop, /** @type {Element} */ anchor, /** @type {{ align?: 'start' | 'end' }} */ { align = 'end' } = {}) {
  const a = anchor.getBoundingClientRect(), p = pop.getBoundingClientRect(), pad = 8;
  let left = align === 'end' ? a.right - p.width : a.left;
  left = Math.max(pad, Math.min(left, innerWidth - p.width - pad));
  let top = a.bottom + 6;
  if (top + p.height > innerHeight - pad && a.top - p.height - 6 > pad) top = a.top - p.height - 6;
  pop.style.left = left + 'px'; pop.style.top = top + 'px';
}
const showPop = (/** @type {HTMLElement} */ pop, /** @type {Element} */ anchor, /** @type {{ align?: 'start' | 'end' } | undefined} */ options = undefined) => {
  if (!pop.isConnected) document.body.append(pop);
  if (supportsPopover()) { try { pop.showPopover(); } catch { /* already open */ } } else pop.hidden = false;
  place(pop, anchor, options);
};
const hidePop = (/** @type {HTMLElement} */ pop) => { if (supportsPopover()) { try { pop.hidePopover(); } catch { /* closed */ } } else pop.hidden = true; };
const isOpen = (/** @type {HTMLElement} */ pop) => (supportsPopover() ? pop.matches(':popover-open') : !pop.hidden);

/**
 * "What's this?" — a small ⓘ that explains a concept in one friendly sentence.
 * @param {string} text
 * @param {{ title?: string, label?: string }} [options]
 */
export function whatsThis(text, { title, label = "What's this?" } = {}) {
  const pop = el('div.ds-pop', { popover: 'auto', role: 'tooltip', id: nextId('ds-help') }, title ? el('strong', title) : null, el('p', text));
  const btn = el('button.ds-help', { type: 'button', 'aria-label': title ? `${label} ${title}` : label, 'aria-describedby': pop.id, 'aria-expanded': 'false' }, icon('info'));
  btn.addEventListener('click', event => {
    event.stopPropagation();
    if (isOpen(pop)) hidePop(pop); else showPop(pop, btn, { align: 'start' });
  });
  pop.addEventListener('toggle', e => btn.setAttribute('aria-expanded', String(e.newState === 'open')));
  return btn;
}

// ───────────────────────────────────────────────────────────── toast + confirm
/** @type {HTMLDivElement | undefined} */ let toastHost;
const toastRegion = () => {
  if (toastHost?.isConnected) return toastHost;
  toastHost = el('div.ds-toasts', { popover: supportsPopover() ? 'manual' : null, role: 'status', 'aria-live': 'polite' });
  document.body.append(toastHost); return toastHost;
};
/**
 * Show a short message. `undo` adds an Undo button; `action: { label, run }` any other action.
 * Returns `{ dismiss() }`. Toasts float above open sheets.
 * @param {string} message
 * @param {{ undo?: () => unknown, action?: { label: string, run(): unknown } | null, tone?: string, icon?: string | null, duration?: number }} [options]
 */
export function toast(message, { undo, action, tone, icon: ic = tone === 'danger' ? 'alert' : 'check', duration = undo || action ? 7000 : 4000 } = {}) {
  const host = toastRegion();
  const node = el(`div.ds-toast${tone ? '.' + tone : ''}`, ic ? icon(ic) : null, el('span', message));
  /** @type {ReturnType<typeof setTimeout> | undefined} */ let timer;
  const dismiss = () => {
    clearTimeout(timer); node.classList.add('leaving');
    setTimeout(() => { node.remove(); if (!host.childElementCount && supportsPopover()) { try { host.hidePopover(); } catch { /* closed */ } } }, 180);
  };
  for (const act of /** @type {{ label: string, run(): unknown }[]} */ ([undo ? { label: 'Undo', run: undo } : null, action].filter(Boolean))) {
    node.append(el('button', { type: 'button', onclick: () => { dismiss(); act.run(); } }, act.label));
  }
  host.append(node);
  if (supportsPopover()) { try { host.hidePopover(); } catch { /* closed */ } host.showPopover(); }
  node.addEventListener('pointerenter', () => clearTimeout(timer));
  node.addEventListener('pointerleave', () => { timer = setTimeout(dismiss, 2500); });
  timer = setTimeout(dismiss, duration);
  return { element: node, dismiss };
}
/**
 * Ask in place instead of window.confirm: the trigger is replaced by a short question with two
 * buttons. Resolves true/false. Escape or leaving with Tab keeps the original.
 * @param {HTMLElement} trigger
 * @param {{ message?: string, confirmLabel?: string, cancelLabel?: string, tone?: string }} [options]
 * @returns {Promise<boolean>}
 */
export function confirmInPlace(trigger, { message = 'Are you sure?', confirmLabel = 'Delete', cancelLabel = 'Keep', tone = 'danger' } = {}) {
  return new Promise(resolve => {
    const yes = el(`button.ds-btn.sm${tone === 'danger' ? '.danger' : ''}`, { type: 'button' }, confirmLabel);
    const no = el('button.ds-btn.sm.secondary', { type: 'button' }, cancelLabel);
    const box = el(`span.ds-confirm${tone === 'danger' ? '' : '.neutral'}`, { role: 'group', 'aria-label': message }, el('span', message), yes, no);
    const done = (/** @type {boolean} */ result) => { box.remove(); trigger.hidden = false; trigger.focus(); resolve(result); };
    yes.onclick = () => done(true); no.onclick = () => done(false);
    box.addEventListener('keydown', event => { if (event.key === 'Escape') { event.stopPropagation(); done(false); } });
    trigger.hidden = true; trigger.after(box); no.focus();
  });
}

// ───────────────────────────────────────────────────────────── menu
/**
 * Overflow menu on `trigger`. Items: `{ label, hint?, icon?, run?, href?, tone?: 'danger' }`,
 * `{ section: 'Label' }` or `'-'`. Arrow keys, Home/End, Escape; a bottom sheet on phones.
 * Returns `{ element, open(), close(), setItems(items), destroy() }`.
 * @param {HTMLElement} trigger
 * @param {{ items?: readonly MenuItem[], label?: string }} [options]
 */
export function mountMenu(trigger, { items = [], label = 'More options' } = {}) {
  const menu = el('div.ds-menu', { popover: supportsPopover() ? 'auto' : null, role: 'menu', 'aria-label': label, id: nextId('ds-menu'), hidden: !supportsPopover() });
  trigger.setAttribute('aria-haspopup', 'menu'); trigger.setAttribute('aria-expanded', 'false'); trigger.setAttribute('aria-controls', menu.id);
  const entries = () => [...menu.querySelectorAll('.ds-menuitem')];
  const setItems = (/** @type {readonly MenuItem[]} */ list) => {
    menu.replaceChildren(...list.map(item => {
      if (item === '-') return el('hr', { role: 'separator' });
      if (item.section) return el('div.ds-menu-label', { role: 'presentation' }, item.section);
      const body = el('span', item.label, item.hint ? el('small', item.hint) : null);
      const node = el(item.href ? 'a.ds-menuitem' : 'button.ds-menuitem', { role: 'menuitem', tabindex: -1, href: item.href, type: item.href ? null : 'button' },
        item.icon ? glyph(item.icon) : null, body);
      if (item.tone) node.classList.add(item.tone);
      node.addEventListener('click', () => { close(false); item.run?.(); });
      return node;
    }));
  };
  const open = () => { showPop(menu, trigger); entries()[0]?.focus(); };
  const close = (refocus = true) => { hidePop(menu); if (refocus) trigger.focus(); };
  trigger.addEventListener('click', () => (isOpen(menu) ? close() : open()));
  trigger.addEventListener('keydown', (/** @type {KeyboardEvent} */ event) => { if (event.key === 'ArrowDown') { event.preventDefault(); open(); } });
  menu.addEventListener('toggle', event => trigger.setAttribute('aria-expanded', String(event.newState === 'open')));
  menu.addEventListener('keydown', event => {
    const list = entries(), i = list.indexOf(/** @type {PageElement} */ (document.activeElement));
    const go = (/** @type {number} */ n) => { event.preventDefault(); list[(n + list.length) % list.length]?.focus(); };
    if (event.key === 'ArrowDown') go(i + 1); else if (event.key === 'ArrowUp') go(i - 1);
    else if (event.key === 'Home') go(0); else if (event.key === 'End') go(list.length - 1);
    else if (event.key === 'Escape') { event.preventDefault(); close(); } else if (event.key === 'Tab') close(false);
  });
  setItems(items);
  return { element: menu, open, close, setItems, destroy() { menu.remove(); } };
}

// ───────────────────────────────────────────────────────────── sync + app shell
/** @type {Record<SyncState['kind'], [label: string, detail: string]>} */
const SYNC = {
  saved: ['Saved on this device', 'Showing what this device saved last time while it catches up.'],
  syncing: ['Syncing…', 'Your changes are saved here and are on their way to everyone else.'],
  offline: ['Offline · changes kept', 'You can keep working. Everything you change is saved on this device and syncs when you are back online.'],
  joining: ['Waiting to join', 'Someone on this page needs to let this device in. You can look around meanwhile.'],
  current: ['Up to date', 'Everything you see is current, and your changes reach everyone right away.'],
  attention: ['Needs attention', 'This page could not open its local data. Your drafts are safe; try reloading.'],
};
/**
 * Plain-language sync state from a session status (the shapes `syncState` in
 * helpers/persisted-view.mjs reads) plus `navigator.onLine` and the live-view `stale` flag.
 * Returns `{ kind, label, detail, pending }`.
 * @param {SyncStatus | null | undefined} status
 * @param {{ stale?: boolean, online?: boolean }} [options]
 * @returns {SyncState}
 */
export function syncPillState(status, { stale = false, online = typeof navigator === 'undefined' ? true : navigator.onLine } = {}) {
  const history = status?.extensions?.history, pending = status?.pendingOperations ?? 0;
  /** @type {SyncState['kind']} */ let kind;
  if (status?.materializationError || status?.database === 'failed') kind = 'attention';
  else if (history === 'awaiting-admission') kind = 'joining';
  else if (!online || history === 'unknown') kind = 'offline';
  else if (stale) kind = 'saved';
  else if (!status || history !== 'current' || status.snapshot === 'provisional' || pending > 0) kind = 'syncing';
  else kind = 'current';
  const [label, detail] = SYNC[kind];
  return { kind, label, detail: pending && kind !== 'current' ? `${detail} ${pending === 1 ? 'One change is' : `${pending} changes are`} waiting to sync.` : detail, pending };
}

/**
 * App shell: sticky header (icon, title, subtitle, sync pill, actions, ⋯ menu) and a `main`.
 * Menu items are where system tools live (devices & access, branches, diagnostics, install,
 * developer details). Returns `{ element, main, actions, setTitle, setSubtitle, setSync,
 * bindSession(session, { stale? }) → unbind, setMenu(items), menu, destroy }`.
 * @param {Element} [container]
 * @param {{ icon?: IconSpec, title?: string, subtitle?: string, menu?: readonly MenuItem[], actions?: Child, menuLabel?: string }} [options]
 */
export function mountAppShell(container = document.body, { icon: ic = 'leaf', title = document.title, subtitle = '', menu = [], actions = [], menuLabel = 'More' } = {}) {
  const h1 = el('h1', title), sub = el('p', subtitle);
  const pillText = el('span', 'Opening…');
  const pill = el('button.ds-sync', { type: 'button', dataset: { kind: 'syncing' }, 'aria-label': 'Sync status: opening' }, el('i'), pillText);
  const popTitle = el('strong'), popBody = el('p');
  const pop = el('div.ds-pop', { popover: 'auto' }, popTitle, popBody);
  pill.addEventListener('click', () => (isOpen(pop) ? hidePop(pop) : showPop(pop, pill)));
  const actionBox = el('div.ds-appactions', actions, pill);
  const more = el('button.ds-btn.ghost.round.ds-more', { type: 'button', 'aria-label': menuLabel, title: menuLabel }, icon('more'));
  actionBox.append(more);
  const menuHandle = mountMenu(more, { items: menu, label: menuLabel });
  more.hidden = !menu.length;
  const header = el('header.ds-appbar', el('div.ds-appicon', { 'aria-hidden': 'true' }, glyph(ic)), el('div.ds-apptitle', h1, sub), actionBox);
  const main = el('main.ds-main', { id: 'main' });
  const shell = el('div.ds-shell', header, main);
  container.append(shell);
  /** @type {SyncState | null} */ let last = null;
  /** A state from `syncPillState`, or a session status to derive one from. */
  const setSync = (/** @type {SyncState | SyncStatus | null | undefined} */ status, /** @type {Parameters<typeof syncPillState>[1]} */ options = {}) => {
    const given = /** @type {Partial<SyncState> | null | undefined} */ (status);
    const state = given && typeof given.kind === 'string' && given.label ? /** @type {SyncState} */ (given) : syncPillState(/** @type {SyncStatus | null | undefined} */ (status), options);
    pill.dataset.kind = state.kind; pillText.textContent = state.label;
    pill.setAttribute('aria-label', `Sync status: ${state.label}`);
    popTitle.textContent = state.label; popBody.textContent = state.detail;
    last = state; return state;
  };
  /**
   * @param {{ readonly status?: SyncStatus | null, onStatus?(listener: () => void): () => unknown }} session
   * @param {{ stale?: boolean | (() => boolean) }} [options]
   */
  const bindSession = (session, { stale = () => false } = {}) => {
    const render = () => setSync(session.status, { stale: typeof stale === 'function' ? stale() : stale });
    const off = session.onStatus?.(render) ?? (() => {});
    addEventListener('online', render); addEventListener('offline', render); render();
    return () => { off(); removeEventListener('online', render); removeEventListener('offline', render); };
  };
  return {
    element: shell, header, main, actions: actionBox, menu: menuHandle,
    get sync() { return last; },
    setTitle(/** @type {string} */ text) { h1.textContent = text; }, setSubtitle(/** @type {string} */ text) { sub.textContent = text; sub.hidden = !text; },
    setSync, bindSession,
    setMenu(/** @type {readonly MenuItem[]} */ items) { menuHandle.setItems(items); more.hidden = !items.length; },
    destroy() { menuHandle.destroy(); pop.remove(); shell.remove(); },
  };
}

function sameDocumentHref(/** @type {string} */ href) {
  if (typeof href !== 'string' || !href.startsWith('#')) return href;
  // An immutable asset base may change origin, path, or query. Resolve navigation
  // against the actual document, not against that asset base.
  const page = new URL(location.href), base = new URL(document.baseURI);
  return base.origin === page.origin && base.pathname === page.pathname && base.search === page.search
    ? href : new URL(href, page).href;
}

// ───────────────────────────────────────────────────────────── sheet
/**
 * A detail sheet: side panel on desktop, bottom sheet on phones. Deep-linkable at
 * `#/<path>/<id>` (and `#~<branch>/<path>/<id>`, never dropping the branch). Back and Escape
 * close it; focus is contained while open and restored afterwards.
 *
 * `render(id, body, sheet)` receives a string, the body element, and the sheet API, in that order.
 * It fills the body and may return a cleanup function or `{ update?(), destroy() }`.
 * A synchronous render failure is shown in the sheet and reported only to diagnostics.
 * Set the heading with `sheet.setTitle()`; put actions in `sheet.footer`.
 * Returns `{ element, body, footer, href(id), open(id), close(), current, setTitle, setSubtitle, refresh(), destroy() }`.
 * @param {{
 *   path?: string,
 *   title?: string | ((id: string) => string),
 *   render?: (id: string, body: HTMLDivElement, sheet: Sheet) => void | null | SheetContent | ((() => unknown) & SheetContent),
 *   onClose?: (id: string) => unknown,
 *   label?: string,
 * }} [options]
 * @returns {Sheet}
 */
export function mountSheet({ path = '/item', title = '', render, onClose, label } = {}) {
  const base = '/' + String(path).replace(/^\/+|\/+$/g, '');
  const heading = el('h2', { tabindex: -1, id: nextId('ds-sheet-title') }, '');
  const subtitle = el('p', { hidden: true });
  const closeBtn = el('button.ds-btn.ghost.round', { type: 'button', 'aria-label': 'Close' }, icon('close'));
  const body = el('div.ds-sheet-body'), footer = el('div.ds-sheet-foot');
  const dialog = el('dialog.ds-sheet', { 'aria-labelledby': heading.id, 'aria-label': label },
    el('div.ds-sheet-grip', { 'aria-hidden': 'true' }), el('div.ds-sheet-head', el('div', heading, subtitle), closeBtn), body, footer);
  document.body.append(dialog);
  /** @type {string | null} */ let current = null;
  /** @type {ReturnType<NonNullable<typeof render>> | undefined} */ let handle = null;
  /** @type {HTMLElement | null} */ let returnTo = null;
  let viaNavigation = false, destroyed = false;
  const branch = () => parseRouteHash(location.hash, { defaultPath: '/' }).branch;
  const hashOf = (/** @type {string} */ id) => formatRouteHash(`${base}/${encodeURIComponent(id)}`, { branch: branch(), defaultPath: '/' });
  const href = (/** @type {string} */ id) => sameDocumentHref(hashOf(id));
  const parentHref = () => sameDocumentHref(formatRouteHash(base.split('/').slice(0, -1).join('/') || '/', { branch: branch(), defaultPath: '/' }));
  const match = () => {
    const route = parseRouteHash(location.hash, { defaultPath: '/' });
    if (route.reserved) return null;
    const prefix = base.slice(1).split('/');
    const seg = route.segments;
    return seg.length === prefix.length + 1 && prefix.every((p, i) => seg[i] === p) ? /** @type {string} */ (seg.at(-1)) : null; // the length was just checked
  };
  const cleanup = () => {
    try { if (typeof handle === 'function') handle(); else /** @type {SheetContent | null | undefined} */ (handle)?.destroy?.(); }
    catch (error) { reportFailure(error, 'cleanup'); }
    finally { handle = null; body.replaceChildren(); footer.replaceChildren(); }
  };
  const reportFailure = (/** @type {unknown} */ error, /** @type {string} */ callback) => {
    const context = `mountSheet ${callback}: render(id, body, sheet) takes a string id first, then the body element and the sheet API.`;
    try {
      const diagnostics = /** @type {Partial<Window>} */ (/** @type {unknown} */ (globalThis)).tendril?.errors;
      if (typeof diagnostics?.report === 'function') diagnostics.report(error, context);
      else console.error(context, error);
    } catch { /* An optional diagnostic reporter cannot take down the page. */ }
  };
  const showFailure = (/** @type {unknown} */ error, /** @type {string} */ callback) => {
    handle = null;
    subtitle.hidden = true;
    footer.replaceChildren();
    body.replaceChildren(emptyState({
      icon: 'alert', tone: 'error', title: 'This panel could not open',
      body: 'Close this panel to keep using the page, or try opening it again.',
      action: { label: 'Try again', run: () => api.refresh() },
    }));
    reportFailure(error, callback);
    if (dialog.open) heading.focus({ preventScroll: true });
  };
  const show = (/** @type {string} */ id) => {
    if (current !== id) {
      cleanup(); current = id;
      heading.textContent = '';
      subtitle.hidden = true;
      try {
        heading.textContent = typeof title === 'function' ? title(id) ?? '' : title;
        handle = render?.(id, body, api) ?? null;
      } catch (error) {
        if (!heading.textContent) heading.textContent = label || 'Panel';
        showFailure(error, 'render');
      }
    }
    if (!dialog.open) {
      const active = document.activeElement;
      returnTo = active && active !== document.body && !dialog.contains(active) ? /** @type {HTMLElement} */ (active) : null;
      dialog.showModal(); body.scrollTop = 0;
    }
    heading.focus({ preventScroll: true });
  };
  // Close the dialog and hand focus back at once; the URL catches up on its own (history.back is async,
  // and by then the person may already be typing somewhere else).
  const dismiss = () => {
    if (!dialog.open) return;
    dialog.close();
    const target = returnTo?.isConnected ? returnTo : current !== null ? document.querySelector(`[data-ds-item="${CSS.escape(current)}"]`) : null;
    target?.focus({ preventScroll: false }); returnTo = null;
  };
  const hide = () => {
    if (current === null) return;
    const id = current;
    dismiss(); current = null;
    cleanup();
    onClose?.(id);
  };
  const sync = (navigated = false) => {
    if (destroyed) return;
    const id = match();
    if (id !== null) { if (navigated && current === null) viaNavigation = true; show(id); } else { viaNavigation = false; hide(); }
  };
  const onHash = () => sync(true);
  addEventListener('hashchange', onHash);
  const close = () => {
    if (current === null) return;
    hide();
    // Opened by in-app navigation: step back so Back/Forward stay honest. Deep link: replace.
    if (viaNavigation) history.back();
    else { history.replaceState(history.state, '', parentHref()); sync(); }
  };
  closeBtn.addEventListener('click', close);
  dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
  dialog.addEventListener('click', event => { if (event.target === dialog) close(); });
  // Keep Tab inside the sheet (a modal dialog alone lets focus escape to the browser chrome).
  dialog.addEventListener('keydown', event => {
    if (event.key !== 'Tab') return;
    const list = [...dialog.querySelectorAll('a[href],button,input,select,textarea,summary,[tabindex]:not([tabindex="-1"])')]
      .filter(n => !n.disabled && !n.closest('[hidden]') && n.getClientRects().length);
    if (!list.length) return;
    const first = list[0], last = /** @type {PageElement} */ (list.at(-1)), at = document.activeElement;
    if (event.shiftKey && (at === first || at === heading)) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && at === last) { event.preventDefault(); first.focus(); }
  });
  /** @type {Sheet} */
  const api = {
    element: dialog, body, footer, href,
    get current() { return current; },
    open(id) { location.hash = hashOf(id); },
    close,
    setTitle(text) { heading.textContent = text; },
    setSubtitle(text) { subtitle.textContent = text ?? ''; subtitle.hidden = !text; },
    refresh() {
      if (current === null) return;
      const content = /** @type {SheetContent | null | undefined} */ (handle);
      if (content?.update) {
        try { content.update(); }
        catch (error) { cleanup(); showFailure(error, 'update'); }
      } else {
        const id = current; current = null; show(id);
      }
    },
    destroy() { destroyed = true; removeEventListener('hashchange', onHash); cleanup(); dialog.remove(); },
  };
  queueMicrotask(() => sync(false));
  return api;
}

// ───────────────────────────────────────────────────────────── empty state
/**
 * Friendly empty state: art, one sentence, one clear next step and suggestion chips.
 * @param {EmptyContent & { tone?: string }} [options]
 */
export function emptyState({ icon: ic = 'inbox', title, body, action, suggestions = [], tone } = {}) {
  return el(`div.ds-empty${tone === 'error' ? '.error' : ''}`, { role: tone === 'error' ? 'alert' : null },
    el('div.ds-empty-art', { 'aria-hidden': 'true' }, glyph(ic)), el('h3', title), body ? el('p', body) : null,
    action ? el('button.ds-btn', { type: 'button', onclick: action.run, style: 'margin-top:.5rem' }, action.icon ? glyph(action.icon) : null, action.label) : null,
    suggestions.length ? el('div.ds-chips', suggestions.map(s => chip(s.label, { onClick: s.run, tone: 'suggest', icon: s.icon }))) : null);
}

// ───────────────────────────────────────────────────────────── collection
/**
 * Searchable, filterable, sortable cards or list. Every item is a link (`href(item)`, usually
 * `sheet.href(item.id)`) so it clicks through and has a URL.
 *
 * Items: `{ id, title, subtitle?, icon?, badge?: {text,tone}, tags?: [], meta?: Node|string, at?: Date|ms, searchText? }`
 * or anything with `toCard(item)`. Options: `search: { placeholder, fields(item) }`,
 * `filters: [{ id, label, test(item) }]`, `sorts: [{ id, label, compare(a,b) }]`, `layout: 'cards'|'list'`,
 * `empty: { icon, title, body, action, suggestions }`, `noun: ['item','items']`, `pageSize`.
 * Returns `{ element, setItems(items), setLoading(bool), setError(error|null), setLayout, focusItem(id), state, destroy() }`.
 * @template {{ id: string, searchText?: string }} T
 * @param {Element} container
 * @param {{
 *   items?: T[] | null,
 *   href?: (item: T) => string,
 *   toCard?: (item: T) => CollectionCard<T>,
 *   search?: { placeholder?: string, label?: string, fields?(item: T): readonly string[] | null | undefined, remote?(query: string): unknown, debounceMs?: number, emptyHint?: string },
 *   filters?: readonly { id: string, label: string, test?(item: T): unknown }[],
 *   sorts?: readonly { id: string, label: string, compare(a: T, b: T): number }[],
 *   layout?: 'cards' | 'list',
 *   empty?: EmptyContent,
 *   noun?: readonly [one: string, many: string],
 *   pageSize?: number,
 *   loading?: boolean,
 *   label?: string,
 *   selected?: () => string | null | undefined,
 *   onOpen?: (item: T, event: MouseEvent) => unknown,
 * }} [options]
 */
export function mountCollection(container, {
  items = [], href = item => `#${encodeURIComponent(item.id)}`, toCard = item => /** @type {CollectionCard<T>} */ (/** @type {unknown} */ (item)), search = {}, filters = [], sorts = [],
  layout = 'cards', empty = {}, noun = ['item', 'items'], pageSize = 60, loading = items == null, label, selected, onOpen,
} = {}) {
  const state = { query: '', filter: /** @type {string | null} */ (filters[0]?.id ?? null), sort: /** @type {string | null} */ (sorts[0]?.id ?? null), limit: pageSize };
  let list = items ?? [], isLoading = loading, emptySpec = empty;
  /** @type {CollectionError | null} */ let error = null;
  const input = el('input.ds-input', { type: 'search', placeholder: search.placeholder ?? `Search ${noun[1]}`, 'aria-label': search.label ?? `Search ${noun[1]}`, autocomplete: 'off', enterkeyhint: 'search' });
  const kbd = el('span.ds-kbd', { 'aria-hidden': 'true', title: 'Press / to search' }, '/');
  const clear = el('button.ds-btn.ghost.round.sm.ds-clear', { type: 'button', 'aria-label': 'Clear search', hidden: true }, icon('close'));
  const searchBox = el('div.ds-search', icon('search'), input, kbd, clear);
  const sortSel = sorts.length > 1 ? el('select.ds-input.ds-sort', { 'aria-label': 'Sort' }, sorts.map(s => el('option', { value: s.id }, s.label))) : null;
  const chips = filters.length ? el('div.ds-chips.scroll', { role: 'toolbar', 'aria-label': 'Filters' }) : null;
  const count = el('p.ds-count-line', { role: 'status', 'aria-live': 'polite' });
  const ul = el('ul.ds-items', { 'aria-label': label ?? humanize(noun[1]) });
  const more = el('button.ds-btn.secondary.ds-load-more', { type: 'button', hidden: true, onclick: () => { state.limit += pageSize; render(); } }, `Show more ${noun[1]}`);
  const slot = el('div');
  const root = el('section.ds-collection', el('div.ds-toolbar', searchBox, sortSel), chips, count, ul, slot, more);
  container.append(root);

  const text = (/** @type {T} */ item) => { const c = toCard(item); return [c.title, c.subtitle, ...(c.tags ?? []), item.searchText, ...(search.fields?.(item) ?? [])].filter(Boolean).join(' ').toLocaleLowerCase(); };
  const visible = () => {
    // search.remote: the page searches (for example in a reducer) and hands back matches in relevance order.
    const words = search.remote ? [] : state.query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const f = filters.find(x => x.id === state.filter);
    const out = list.filter(item => (!f?.test || f.test(item)) && words.every(w => text(item).includes(w)));
    const s = search.remote && state.query ? null : sorts.find(x => x.id === state.sort);
    return s ? out.sort(s.compare) : out;
  };
  const card = (/** @type {T} */ item) => {
    const c = toCard(item);
    const meta = el('div.ds-item-meta', c.badge ? badge(c.badge.text, c.badge.tone) : null,
      (c.tags ?? []).slice(0, 4).map(t => el('span.ds-chip.tag', t)), c.meta ?? null, c.at != null ? timeAgo(c.at) : null);
    const rawHref = href(item);
    const aProps = {
      href: rawHref ? sameDocumentHref(rawHref) : '#',
      dataset: { dsItem: item.id },
      'aria-current': String(item.id !== undefined && selected?.() === item.id),
      ...(c.external ? { target: '_blank', rel: 'noopener' } : {}),
      ...(onOpen ? { onclick: (/** @type {MouseEvent} */ ev) => { if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button !== 0) return; onOpen(item, ev); } } : {}),
    };
    const a = el('a.ds-item', aProps,
      el('span.ds-item-icon', { 'aria-hidden': 'true' }, glyph(c.icon ?? 'chevron')),
      el('span.ds-item-title', el('span', c.title ?? 'Untitled')),
      c.subtitle ? el('span.ds-item-sub', c.subtitle) : null, meta.childElementCount ? meta : null);
    if (!c.subtitle && !meta.childElementCount) /** @type {HTMLElement} */ (a.firstChild).style.gridRow = 'span 1'; // the icon
    if (!c.action) return el('li', a);
    const actBtn = el('button.ds-btn.ghost.round.sm.ds-item-action', {
      type: 'button',
      'aria-label': c.action.ariaLabel ?? c.action.label ?? `Manage ${c.title ?? 'item'}`,
      title: c.action.title ?? c.action.label ?? 'Manage',
      dataset: { dsItemAction: item.id, ...(c.action.dataset ?? {}) },
      onclick: (/** @type {MouseEvent} */ ev) => { ev.preventDefault(); ev.stopPropagation(); c.action?.run?.(item, ev); },
    }, c.action.icon ? icon(c.action.icon) : icon('more'));
    return el('li.has-action', a, actBtn);
  };
  const renderChips = () => {
    if (!chips) return;
    chips.replaceChildren(...filters.map(f => chip(f.label, { pressed: state.filter === f.id, count: f.test ? list.filter(f.test).length : list.length,
      onClick: () => { state.filter = f.id; state.limit = pageSize; render(); } })));
  };
  function render() {
    const focusedId = ul.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement).dataset.dsItem : null;
    renderChips(); slot.replaceChildren(); clear.hidden = !state.query; kbd.hidden = Boolean(state.query);
    root.setAttribute('aria-busy', String(isLoading));
    if (error) {
      ul.replaceChildren(); more.hidden = true; count.textContent = '';
      slot.append(emptyState({ tone: 'error', icon: 'alert', title: error.title ?? 'This list could not load', body: error.detail ?? 'Your changes are safe on this device.', action: error.retry ? { label: 'Try again', icon: 'refresh', run: error.retry } : null }));
      return;
    }
    if (isLoading) {
      count.textContent = `Loading ${noun[1]}…`; more.hidden = true;
      ul.replaceChildren(...Array.from({ length: 6 }, () => el('li', skeleton({ card: true }))));
      return;
    }
    const all = visible(), shown = all.slice(0, state.limit);
    ul.replaceChildren(...shown.map(card));
    more.hidden = all.length <= shown.length;
    count.textContent = search.remote && state.query ? (all.length ? `${all.length} ${all.length === 1 ? 'match' : 'matches'}, best first` : '')
      : !list.length ? '' : all.length === list.length ? `${list.length} ${list.length === 1 ? noun[0] : noun[1]}` : `${all.length} of ${list.length} ${noun[1]}`;
    if (sortSel) sortSel.hidden = Boolean(search.remote && state.query);
    if (search.remote && state.query && !all.length) {
      slot.append(emptyState({ icon: 'search', title: `Nothing matches “${state.query}”`, body: search.emptyHint ?? 'Try fewer words or another filter.',
        action: { label: 'Show everything', run: () => setQuery('') } }));
    } else if (!list.length) slot.append(emptyState({ icon: emptySpec.icon ?? 'inbox', title: emptySpec.title ?? `No ${noun[1]} yet`, body: emptySpec.body, action: emptySpec.action, suggestions: emptySpec.suggestions }));
    else if (!all.length) {
      slot.append(emptyState({ icon: 'search', title: state.query ? `Nothing matches “${state.query}”` : `No ${noun[1]} here`, body: 'Try fewer words or another filter.',
        action: { label: 'Show everything', run: () => { state.filter = filters[0]?.id ?? null; setQuery(''); } } }));
    }
    if (focusedId) ul.querySelector(`[data-ds-item="${CSS.escape(focusedId)}"]`)?.focus();
  }
  /** @type {ReturnType<typeof setTimeout>} */
  let remoteTimer;
  function setQuery(/** @type {string} */ value, { focus = true } = {}) {
    input.value = value; state.query = value.trim(); state.limit = pageSize;
    if (search.remote) { clearTimeout(remoteTimer); search.remote(state.query); }
    render(); if (focus) input.focus();
  }
  input.addEventListener('input', () => {
    state.query = input.value.trim(); state.limit = pageSize;
    if (search.remote) { clearTimeout(remoteTimer); remoteTimer = setTimeout(() => search.remote?.(state.query), search.debounceMs ?? 140); }
    render();
  });
  input.addEventListener('keydown', event => {
    if (event.key === 'Escape' && input.value) { event.stopPropagation(); setQuery(''); }
    if (event.key === 'ArrowDown') { event.preventDefault(); ul.querySelector('a')?.focus(); }
  });
  clear.addEventListener('click', () => setQuery(''));
  sortSel?.addEventListener('change', () => { state.sort = sortSel.value; render(); });
  ul.addEventListener('keydown', event => {
    const links = [...ul.querySelectorAll('a.ds-item')], i = links.indexOf(/** @type {PageElement} */ (document.activeElement));
    if (i < 0) return;
    const cols = Math.max(1, links.filter(l => l.getBoundingClientRect().top === links[0].getBoundingClientRect().top).length);
    const step = /** @type {Record<string, number | undefined>} */ ({ ArrowRight: 1, ArrowLeft: -1, ArrowDown: cols, ArrowUp: -cols, Home: -i, End: links.length - 1 - i })[event.key];
    if (step === undefined) return;
    event.preventDefault();
    if (event.key === 'ArrowUp' && i - cols < 0) { input.focus(); return; }
    links[Math.max(0, Math.min(links.length - 1, i + step))]?.focus();
  });
  const slash = (/** @type {KeyboardEvent} */ event) => {
    if (event.key !== '/' || event.metaKey || event.ctrlKey || !root.isConnected) return;
    const t = /** @type {Element} */ (event.target);
    if (t.closest?.('input,textarea,select,[contenteditable=true],dialog')) return;
    event.preventDefault(); input.focus();
  };
  document.addEventListener('keydown', slash);
  const setLayout = (/** @type {'cards' | 'list'} */ value) => { ul.classList.toggle('list', value === 'list'); };
  setLayout(layout); render();
  return {
    element: root, input, toolbar: /** @type {Element} */ (root.firstElementChild), get state() { return { ...state }; },
    setQuery: (/** @type {string} */ value, /** @type {{ focus?: boolean } | undefined} */ options = undefined) => setQuery(value, { focus: false, ...options }),
    setItems(/** @type {T[] | null | undefined} */ next) { list = next ?? []; isLoading = false; error = null; render(); },
    setEmpty(/** @type {EmptyContent | null | undefined} */ next) { emptySpec = next ?? {}; render(); },
    setLoading(value = true) { isLoading = value; render(); },
    setError(/** @type {string | CollectionError | null | undefined} */ value) { error = value ? (typeof value === 'string' ? { title: value } : value) : null; render(); },
    setLayout, refresh: render,
    focusItem(/** @type {string} */ id) { ul.querySelector(`[data-ds-item="${CSS.escape(id)}"]`)?.focus(); },
    destroy() { document.removeEventListener('keydown', slash); root.remove(); },
  };
}

// ───────────────────────────────────────────────────────────── suggestions
const norm = (/** @type {unknown} */ s) => String(s ?? '').trim();
/** @returns {Suggestion} */
const asSuggestion = (/** @type {unknown} */ s) => {
  const given = /** @type {Partial<Suggestion>} */ (s);
  return typeof s === 'object' && s !== null ? { ...given, value: norm(given.value ?? given.label), label: given.label ?? norm(given.value) } : { value: norm(s), label: norm(s) };
};
/**
 * A local suggestion provider over existing records and recent values. `source` is an array
 * (strings or objects) or a function returning one; `pick(record)` extracts the string.
 * Prefix matches rank first, then word starts, then substrings; frequent values rank higher.
 * Returns `(query) => [{ value, label, detail? }]`.
 * @template R
 * @param {readonly R[] | (() => readonly R[] | null | undefined) | null | undefined} source
 * @param {{ pick?: (record: R) => unknown, limit?: number, recent?: readonly string[] | (() => readonly string[] | null | undefined), detail?: (record: R) => string | undefined }} [options]
 */
export function localSuggestions(source, { pick = r => { const record = /** @type {{ value?: unknown, label?: unknown, title?: unknown } | null | undefined} */ (r); return typeof r === 'string' ? r : record?.value ?? record?.label ?? record?.title; }, limit = 8, recent, detail } = {}) {
  return (/** @type {{ value?: string } | undefined} */ { value = '' } = {}) => {
    const q = norm(value).toLocaleLowerCase();
    /** @type {Map<string, { value: string, label: string, score: number, detail: string | undefined }>} */
    const counts = new Map();
    const add = (/** @type {unknown} */ v, /** @type {number} */ weight, /** @type {string | undefined} */ d = undefined) => {
      const s = norm(v); if (!s) return;
      const key = s.toLocaleLowerCase(), prev = counts.get(key);
      counts.set(key, { value: s, label: s, score: (prev?.score ?? 0) + weight, detail: prev?.detail ?? d });
    };
    for (const v of (typeof recent === 'function' ? recent() : recent) ?? []) add(v, 3, 'Recent');
    for (const r of (typeof source === 'function' ? source() : source) ?? []) add(pick(r), 1, detail?.(r));
    const ranked = [];
    for (const [key, s] of counts) {
      if (q && key === q) continue;
      const rank = !q ? 3 : key.startsWith(q) ? 0 : key.split(/[\s/-]+/).some(w => w.startsWith(q)) ? 1 : key.includes(q) ? 2 : -1;
      if (rank >= 0) ranked.push({ ...s, rank });
    }
    return ranked.sort((a, b) => a.rank - b.rank || b.score - a.score || a.value.localeCompare(b.value)).slice(0, limit)
      .map(({ value: v, label: l, detail: d }) => ({ value: v, label: l, ...(d ? { detail: d } : {}) }));
  };
}
/**
 * Most-recent-first values. `onChange(list)` lets you persist them (e.g. in your view store).
 * @param {readonly string[]} [initial]
 * @param {{ max?: number, onChange?: (list: string[]) => unknown }} [options]
 */
export function createRecents(initial = [], { max = 12, onChange } = {}) {
  let list = [...initial];
  return {
    list: () => [...list],
    add(/** @type {unknown} */ value) {
      const v = norm(value); if (!v) return;
      list = [v, ...list.filter(x => x.toLocaleLowerCase() !== v.toLocaleLowerCase())].slice(0, max);
      onChange?.([...list]);
    },
  };
}

const highlight = (/** @type {string} */ label, /** @type {string} */ q) => {
  const i = q ? label.toLocaleLowerCase().indexOf(q.toLocaleLowerCase()) : -1;
  return i < 0 ? [label] : [label.slice(0, i), el('mark', label.slice(i, i + q.length)), label.slice(i + q.length)];
};

/**
 * Smart input: text, textarea (`multiline`), or select-like (`options`, `strict`) with
 * autosizing, local autocomplete (listbox + ghost completion, Tab/→ accepts), suggestion chips
 * and pluggable providers. Manual providers (the agent) appear as a "✨ Suggest" button only
 * while available; their results are chips the person accepts — never applied silently.
 *
 * Options: `label`, `hint`, `help` (What's this? text), `value`, `placeholder`, `multiline`,
 * `options: [{value,label}]|string[]`, `strict`, `providers: [fn | { suggest(query,{signal}), manual?, available?, subscribe? }]`,
 * `context` (object or fn, sent to providers), `field` (name), `chips: 'empty'|'always'|'never'`,
 * `draft: { load(): string?, save(value) }`, `onInput(value)`, `onPick(suggestion)` (default sets the value),
 * `onSubmit(value)` (Enter on single line / ⌘/Ctrl+Enter on multiline), `required`, `maxlength`, `id`.
 * Returns `{ element, input, value, setValue(v), setError(msg), focus(), refresh(), destroy() }`.
 * @param {Element | null | undefined} container
 * @param {{
 *   label?: string, hint?: string, help?: string, value?: string, placeholder?: string, multiline?: boolean,
 *   options?: readonly ChoiceOption[], strict?: boolean, providers?: readonly SuggestProvider[],
 *   context?: Record<string, unknown> | (() => Record<string, unknown> | null | undefined), field?: string, chips?: 'empty' | 'always' | 'never',
 *   draft?: { load?(): string | null | undefined, save?(value: string): unknown },
 *   onInput?: (value: string) => unknown, onPick?: (suggestion: Suggestion) => unknown, onSubmit?: (value: string) => unknown,
 *   required?: boolean, maxlength?: number, id?: string, compact?: boolean, type?: string, inputmode?: string, autocomplete?: string,
 * }} [options]
 */
export function mountSmartInput(container, {
  label, hint, help, value = '', placeholder = '', multiline = false, options, strict = false, providers = [], context, field,
  chips: chipMode = 'empty', draft, onInput, onPick, onSubmit, required = false, maxlength, id = nextId('ds-in'), compact = false, type = 'text',
  inputmode, autocomplete = 'off',
} = {}) {
  const opts = (options ?? []).map(asSuggestion);
  const local = [...(opts.length ? [localSuggestions(opts, { limit: 50 })] : []), ...providers.filter(p => typeof p === 'function' || !p.manual)];
  const manual = /** @type {SuggestObject[]} */ (providers.filter(p => typeof p === 'object' && p.manual));
  const listId = `${id}-list`, hintId = `${id}-hint`, errId = `${id}-err`;
  const input = multiline
    ? el('textarea.ds-input', { id, rows: 3, placeholder, maxlength, required })
    : el('input.ds-input', { id, type, placeholder, maxlength, required, autocomplete, inputmode, role: 'combobox', 'aria-autocomplete': 'both', 'aria-expanded': 'false', 'aria-controls': listId });
  input.value = draft?.load?.() ?? value ?? '';
  const inputElement = /** @type {HTMLElement} */ (input); // one event map for both kinds
  const ghost = multiline ? null : el('div.ds-ghost', { 'aria-hidden': 'true' });
  const listbox = el('ul.ds-listbox', { id: listId, role: 'listbox', hidden: true, 'aria-label': 'Suggestions' });
  const suggestBtn = manual.length ? el('button.ds-suggest-btn', { type: 'button', hidden: true }, spark(), el('span', 'Suggest')) : null;
  // With a label, "✨ Suggest" sits in the label row and never covers what the person types.
  const overlay = suggestBtn && !label;
  const control = el('div.ds-control', input, ghost, overlay ? suggestBtn : null, listbox);
  if (overlay) control.classList.add('has-action');
  const row = el('div.ds-suggestions', { hidden: true, 'aria-label': 'Suggestions', role: 'group' });
  const hintNode = hint ? el('p.ds-hint', { id: hintId }, hint) : null;
  const err = el('p.ds-error', { id: errId, hidden: true, role: 'alert' });
  input.setAttribute('aria-describedby', [hintNode && hintId, errId].filter(Boolean).join(' '));
  const labelRow = label ? el('div.ds-field-label', el('label', { for: id }, label, required || compact ? null : el('span.ds-optional', ' optional')), help ? whatsThis(help, { title: label }) : null, suggestBtn) : null;
  if (!label && placeholder) input.setAttribute('aria-label', placeholder);
  const root = el('div.ds-field', labelRow, control, hintNode, row, err);
  container?.append(root);

  /** @type {Suggestion[]} */ let items = [];
  /** @type {Suggestion[]} */ let agentChips = [];
  /** @type {AbortController | null} */ let abort = null;
  /** @type {ReturnType<typeof setTimeout> | undefined} */ let dirtyTimer;
  let active = -1, agentBy = 'Suggested', seq = 0, quiet = false;
  const ctx = () => (typeof context === 'function' ? context() : context) ?? {};
  /** @returns {SuggestQuery} */
  const query = () => ({ value: input.value, field: field ?? label ?? id, label, context: ctx(), kind: multiline ? 'text' : opts.length ? 'choice' : 'text', options: opts.map(o => o.value) });
  const pick = (/** @type {Suggestion} */ s) => {
    if (onPick) onPick(s);
    else { input.value = s.value; input.dispatchEvent(new Event('input', { bubbles: true })); }
    close(); agentChips = agentChips.filter(c => c !== s); renderRow(); quiet = true; input.focus();
  };
  const close = () => { listbox.hidden = true; active = -1; input.setAttribute('aria-expanded', 'false'); input.removeAttribute('aria-activedescendant'); };
  const paintGhost = () => {
    if (!ghost) return;
    const v = input.value, top = items[0];
    const completes = v && top && document.activeElement === input && top.value.toLocaleLowerCase().startsWith(v.toLocaleLowerCase()) && top.value.length > v.length && input.selectionStart === v.length;
    ghost.replaceChildren(...(completes ? [v, el('b', top.value.slice(v.length)), el('kbd', 'Tab')] : []));
    ghost.style.paddingLeft = getComputedStyle(input).paddingLeft;
  };
  const paintList = () => {
    const q = input.value.trim();
    listbox.replaceChildren(...items.map((s, i) => {
      const li = el('li.ds-option', { role: 'option', id: `${id}-opt-${i}`, 'aria-selected': String(i === active) },
        s.source === 'agent' ? spark() : s.detail === 'Recent' ? icon('clock') : null, el('span', highlight(s.label, q)), s.detail || s.why ? el('small', s.detail ?? s.why) : null);
      li.addEventListener('pointerdown', event => { event.preventDefault(); pick(s); });
      return li;
    }));
    const showList = !quiet && !multiline && items.length > 0 && document.activeElement === input && !(items.length === 1 && items[0].value === input.value);
    listbox.hidden = !showList; input.setAttribute('aria-expanded', String(showList));
    if (active >= 0) { input.setAttribute('aria-activedescendant', `${id}-opt-${active}`); listbox.children[active]?.scrollIntoView({ block: 'nearest' }); }
    else input.removeAttribute('aria-activedescendant');
  };
  const renderRow = () => {
    const showLocal = chipMode === 'always' || (chipMode === 'empty' && !input.value.trim());
    const localChips = showLocal && !multiline ? items.slice(0, 5) : [];
    const all = [...agentChips.map(s => ({ ...s, source: 'agent' })), ...localChips.filter(s => !agentChips.some(a => a.value === s.value))];
    row.replaceChildren(...(all.length ? [el('span.ds-suggest-label', agentChips.length ? agentBy : 'Try')] : []),
      ...all.map(s => chip(s.label.length > 60 ? s.label.slice(0, 57) + '…' : s.label,
        { onClick: () => pick(s), tone: s.source === 'agent' ? 'suggest' : null, title: s.why ?? s.value, icon: s.source === 'agent' ? spark() : null })),
      ...(agentChips.length ? [el('button.ds-linkbtn', { type: 'button', style: 'font-size:.8rem', onclick: () => { agentChips = []; renderRow(); } }, 'Dismiss')] : []));
    row.hidden = !all.length;
  };
  const refresh = async () => {
    const my = ++seq, q = query();
    /** @type {Suggestion[]} */ const results = [];
    for (const p of local) {
      try { const r = typeof p === 'function' ? p(q) : p.suggest(q, {}); results.push(.../** @type {readonly SuggestionLike[]} */ ((await r) ?? []).map(asSuggestion)); } catch { /* a provider must never break typing */ }
    }
    if (my !== seq) return;
    const seen = new Set(); items = results.filter(s => s.value && !seen.has(s.value.toLocaleLowerCase()) && seen.add(s.value.toLocaleLowerCase())).slice(0, 8);
    if (active >= items.length) active = -1;
    paintList(); paintGhost(); renderRow();
  };
  const acceptGhost = () => {
    const top = items[0];
    if (!ghost?.textContent || !top) return false;
    input.value = top.value; input.dispatchEvent(new Event('input', { bubbles: true })); close(); paintGhost();
    return true;
  };
  const autosize = () => {
    if (!multiline || CSS.supports?.('field-sizing', 'content')) return;
    input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight + 2, 384) + 'px';
  };
  inputElement.addEventListener('input', event => {
    if (event.isTrusted) quiet = false;
    err.hidden = true; input.removeAttribute('aria-invalid'); active = -1; autosize();
    onInput?.(input.value);
    if (draft?.save) { clearTimeout(dirtyTimer); dirtyTimer = setTimeout(() => draft.save?.(input.value), 300); }
    void refresh();
  });
  inputElement.addEventListener('focus', () => void refresh());
  inputElement.addEventListener('blur', () => {
    setTimeout(() => { if (document.activeElement !== input) { close(); paintGhost(); } }, 0);
    // A select-like field snaps a typed label to its option ("pantry" → "Pantry").
    if (strict && input.value && !opts.some(o => o.value === input.value)) {
      const typed = input.value.trim().toLocaleLowerCase();
      const exact = opts.find(o => o.label.toLocaleLowerCase() === typed || o.value.toLocaleLowerCase() === typed);
      if (exact) { input.value = exact.value; input.dispatchEvent(new Event('input', { bubbles: true })); }
    }
  });
  inputElement.addEventListener('keyup', event => { if (event.key === 'ArrowLeft' || event.key === 'Home' || event.key === 'End') paintGhost(); });
  inputElement.addEventListener('keydown', event => {
    const open = !listbox.hidden;
    if (event.key === 'ArrowDown' && items.length && !multiline) { event.preventDefault(); quiet = false; active = (active + 1) % items.length; paintList(); }
    else if (event.key === 'ArrowUp' && open) { event.preventDefault(); active = active <= 0 ? items.length - 1 : active - 1; paintList(); }
    else if (event.key === 'Enter' && open && active >= 0) { event.preventDefault(); pick(items[active]); }
    else if (event.key === 'Escape' && open) { event.preventDefault(); event.stopPropagation(); close(); }
    else if ((event.key === 'Tab' && !event.shiftKey) || (event.key === 'ArrowRight' && input.selectionStart === input.value.length)) { if (acceptGhost()) event.preventDefault(); }
    else if (event.key === 'Enter' && onSubmit && (!multiline || event.metaKey || event.ctrlKey || (multiline && compact && !event.shiftKey))) { event.preventDefault(); onSubmit(input.value); }
  });
  // Manual (agent) providers: visible only while one is available.
  const syncAvailability = () => { if (suggestBtn) suggestBtn.hidden = !manual.some(p => p.available !== false); };
  const unsubs = manual.map(p => p.subscribe?.(syncAvailability) ?? (() => {}));
  syncAvailability();
  suggestBtn?.addEventListener('click', async () => {
    abort?.abort(); abort = new AbortController();
    const { signal } = abort;
    const label$ = /** @type {ChildNode} */ (suggestBtn.lastChild);
    suggestBtn.setAttribute('aria-busy', 'true'); label$.textContent = 'Thinking…';
    /** @type {Suggestion[]} */ const got = [];
    /** @type {string | undefined} */ let by;
    await Promise.all(manual.filter(p => p.available !== false).map(async p => {
      try { const r = await p.suggest(query(), { signal }); got.push(.../** @type {readonly SuggestionLike[]} */ (r ?? []).map(asSuggestion)); by ??= p.label; } catch { /* silent: suggestions are optional */ }
    }));
    suggestBtn.removeAttribute('aria-busy'); label$.textContent = 'Suggest';
    agentChips = got.filter(s => s.value); agentBy = by ? `Suggested by ${by}` : 'Suggested';
    if (!agentChips.length) toast('No suggestions right now', { icon: 'info', duration: 2500 });
    renderRow();
  });
  if (multiline) requestAnimationFrame(autosize);
  if (chipMode === 'always') queueMicrotask(() => void refresh());
  return {
    element: root, input,
    get value() { return input.value; },
    setValue(/** @type {string | null | undefined} */ v) { input.value = v ?? ''; autosize(); void refresh(); },
    setError(/** @type {string | null | undefined} */ message) { err.replaceChildren(...(message ? [icon('alert'), el('span', message)] : [])); err.hidden = !message; if (message) input.setAttribute('aria-invalid', 'true'); else input.removeAttribute('aria-invalid'); },
    showSuggestions(/** @type {readonly SuggestionLike[]} */ list, /** @type {string | undefined} */ by = undefined) { agentChips = list.map(asSuggestion); agentBy = by ?? 'Suggested'; renderRow(); },
    focus() { input.focus(); }, refresh,
    destroy() { abort?.abort(); unsubs.forEach(u => u?.()); root.remove(); },
  };
}

// ───────────────────────────────────────────────────────────── agent suggestions
/** Version tag of the suggestion convention (see DESIGN.md / APP_PATTERNS.md). */
export const SUGGEST_PROTOCOL = 'tendriller.suggest/v1';
/** @typedef {NonNullable<Parameters<typeof suggestionRequest>[0]>} SuggestionIntent */
/**
 * Build the `agentMessage` input for a suggestion request. The `data` JSON is machine-readable;
 * `text` is the same request in one readable sentence for LLM agents.
 * @param {{ field?: string, label?: string, kind?: string, context?: Record<string, unknown> | null, partial?: string, want?: number, options?: readonly unknown[], to?: string[], toHandles?: string[], fromHandle?: string, room?: string }} [options]
 */
export function suggestionRequest({ field, label, kind = 'text', context = {}, partial = '', want = 3, options, to = [], toHandles, fromHandle, room = 'suggest' } = {}) {
  const suggest = { protocol: SUGGEST_PROTOCOL, field: String(field ?? label ?? 'value').slice(0, 64), ...(label ? { label: String(label).slice(0, 80) } : {}), kind,
    want: Math.max(1, Math.min(8, want | 0)), partial: String(partial ?? '').slice(0, 500), context, ...(options?.length ? { options: options.slice(0, 40) } : {}) };
  let data = JSON.stringify({ suggest });
  if (data.length > 12000) { suggest.context = { note: 'context truncated' }; data = JSON.stringify({ suggest }); }
  const ctxText = Object.entries(context ?? {}).filter(([, v]) => typeof v === 'string' || typeof v === 'number').slice(0, 4).map(([k, v]) => `${humanize(k).toLowerCase()} “${String(v).slice(0, 60)}”`).join(', ');
  const text = `✨ Suggest ${suggest.want} ${kind === 'tags' ? 'tags' : 'values'} for “${suggest.label ?? suggest.field}”${ctxText ? ` (${ctxText})` : ''}${suggest.partial ? `, continuing “${suggest.partial.slice(0, 80)}”` : ''}. `
    + 'Reply with JSON {"suggestions":[{"value":"…","why":"…"}]} — see the suggest convention in APP_PATTERNS.md.';
  // `chat` reaches every agent inbox (tendril session inbox / hub wait / agent run); the `suggest`
  // room keeps requests out of the person's main conversation.
  return { channel: 'chat', room, to, ...(toHandles?.length ? { toHandles } : {}), ...(fromHandle ? { fromHandle } : {}), text: text.slice(0, 8000), data, expectReply: true };
}
/**
 * Parse an agent's suggestion reply from `data` (JSON) or `text` (a fenced json block, bare JSON,
 * or a bulleted list as a last resort). Returns `[{ value, label?, why? }]`, never throws.
 * @param {{ data?: unknown, text?: unknown }} [reply]
 * @param {{ want?: number }} [options]
 * @returns {ParsedSuggestion[]}
 */
export function parseSuggestionReply({ data, text } = {}, { want = 8 } = {}) {
  /** @returns {ParsedSuggestion[] | null | undefined} */
  const pickList = (/** @type {unknown} */ obj) => {
    const wrapped = /** @type {{ suggestions?: unknown } | null | undefined} */ (obj);
    const list = /** @type {unknown[] | null} */ (Array.isArray(obj) ? obj : Array.isArray(wrapped?.suggestions) ? wrapped.suggestions : null);
    return /** @type {ParsedSuggestion[] | undefined} */ (list?.map(s => (typeof s === 'string' || typeof s === 'number' ? { value: String(s) } : s && typeof s === 'object' && 'value' in s && s.value != null
      ? { value: Array.isArray(s.value) ? s.value.join(', ') : String(s.value), ...('label' in s && typeof s.label === 'string' ? { label: s.label } : {}), ...('why' in s && typeof s.why === 'string' ? { why: s.why.slice(0, 200) } : {}) } : null)).filter(s => s && s.value.trim()));
  };
  const tryJson = (/** @type {string} */ raw) => { try { return pickList(JSON.parse(raw)); } catch { return null; } };
  let out = typeof data === 'string' ? tryJson(data) : data ? pickList(data) : null;
  const t = String(text ?? '');
  if (!out?.length) { const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(t); if (fence) out = tryJson(fence[1]); }
  if (!out?.length) { const a = t.indexOf('{'), b = t.lastIndexOf('}'); if (a >= 0 && b > a) out = tryJson(t.slice(a, b + 1)); }
  if (!out?.length) out = t.split('\n').map(l => /^\s*(?:[-*•]|\d+[.)])\s+(.+)$/.exec(l)?.[1]).filter(/** @returns {v is string} */ v => Boolean(v)).map(v => ({ value: v.trim().replace(/^["“](.*)["”]$/, '$1') }));
  return (out ?? []).slice(0, want).map(s => ({ ...s, value: s.value.slice(0, 500) }));
}

/**
 * Ask the page's connected agent for semantic suggestions over the agent request pipe
 * (`agentMessage` command + `agentFeed` query, see helpers/agent-pipe.mjs). Presence-aware
 * (agents' cards in the page's presence), never blocking: requests time out silently, offline yields [].
 *
 *   const agent = createAgentSuggestions(session);
 *   mountSmartInput(box, { label: 'Category', providers: [localSuggestions(names), agent.provider({ want: 4 })] });
 *
 * Options: `timeoutMs` (20 s), `prefer` (handle), `fromHandle`, `room` ('suggest'), `presence`
 * (`false` to feed `setPresence(watchAgentsPresence snapshot)` yourself).
 * Returns `{ available, agent, request(intent, {signal}) → Promise<suggestion[]>, provider(defaults) , subscribe(fn) → off, setPresence(map), destroy() }`.
 * @param {AgentSession | null | undefined} session
 * @param {{ timeoutMs?: number, prefer?: string, fromHandle?: string, room?: string, presence?: boolean }} [options]
 */
export function createAgentSuggestions(session, { timeoutMs = 20_000, prefer, fromHandle, room, presence = true } = {}) {
  const life = new AbortController();
  const lifetime = AbortSignal.any(/** @type {AbortSignal[]} */ ([life.signal, session?.signal].filter(Boolean)));
  /** @typedef {{ handle: string, isPrimary: boolean, capabilities: string[], state: string }} AgentState */
  /** @type {Map<string, AgentState>} by author key */
  const agents = new Map();
  /** @type {Set<(available: boolean, agent: ChosenAgent | null) => unknown>} */ const listeners = new Set();
  /** @typedef {{ key: string, handle: string | null, busy: boolean }} ChosenAgent */
  /** @type {ChosenAgent | null} */ let chosen = null;
  const me = () => String(session?.identity?.publicKey ?? '').toLowerCase();
  const online = () => typeof navigator === 'undefined' || navigator.onLine;
  const evaluate = () => {
    const live = [...agents.entries()].filter(([key, a]) => key !== me() && a.state !== 'stopped');
    const score = (/** @type {[string, AgentState]} */ [, a]) => (prefer && a.handle === prefer ? 8 : 0) + (a.capabilities?.includes('suggest') ? 4 : 0) + (a.isPrimary ? 2 : 0) + (a.state === 'busy' ? 0 : 1);
    const best = online() ? live.sort((x, y) => score(y) - score(x))[0] : null;
    const next = best ? { key: best[0], handle: best[1].handle || null, busy: best[1].state === 'busy' } : null;
    if (JSON.stringify(next) !== JSON.stringify(chosen)) { chosen = next; for (const fn of listeners) { try { fn(api.available, chosen); } catch { /* UI */ } } }
  };
  const offStatus = session?.onStatus?.(evaluate) ?? (() => {});
  addEventListener('online', evaluate); addEventListener('offline', evaluate);
  // Agents' cards from the page's presence: an agent is there while its device is online with a listening worker
  const pagePresence = presenceOf(session);
  if (presence && pagePresence) {
    const read = () => {
      agents.clear();
      for (const agent of presenceAgents(pagePresence.online())) {
        const workers = /** @type {readonly { readonly state: string }[]} */ (agent.card.workers);
        agents.set(agent.device.toLowerCase(), { handle: agent.card.handle, isPrimary: agent.card.isPrimary, capabilities: [...agent.card.capabilities],
          state: workers.some(w => w.state === 'busy') ? 'busy' : workers.some(w => w.state === 'listening') ? 'listening' : 'stopped' });
      }
      evaluate();
    };
    const off = pagePresence.onChange(read);
    lifetime.addEventListener('abort', off, { once: true });
    read();
  }
  const waitForReply = (/** @type {string} */ operationId, /** @type {AbortSignal | undefined} */ signal) => new Promise(/** @param {(value: ParsedSuggestion[]) => void} resolve */ resolve => {
    const stop = new AbortController();
    const end = (/** @type {ParsedSuggestion[]} */ value) => { resolve(value); stop.abort(); };
    const all = AbortSignal.any(/** @type {AbortSignal[]} */ ([stop.signal, signal, lifetime, AbortSignal.timeout(timeoutMs)].filter(Boolean)));
    all.addEventListener('abort', () => resolve([]), { once: true });
    const mine = me();
    // Ephemeral answer (preferred: nothing durable): streamAgentReply(…, { done: true }).
    // `request` waits only with a session.
    const live = /** @type {AgentSession} */ (session);
    if (live.signals?.subscribe) {
      const signals = live.signals;
      void (async () => {
        try {
          for await (const frame of /** @type {Required<NonNullable<AgentSession['signals']>>} */ (signals).subscribe({ topics: ['agent/stream'], mode: 'all', signal: all })) {
            const p = /** @type {{ messageOperationId?: unknown, messageAuthor?: unknown, done?: unknown, text?: unknown } | null | undefined} */ (frame.payload);
            if (p?.messageOperationId !== operationId || String(p.messageAuthor ?? '').toLowerCase() !== mine) continue;
            if (p.done !== true) continue; // only the finished preview counts
            const list = parseSuggestionReply({ text: p.text });
            if (list.length) end(list);
          }
        } catch { /* fall through to durable replies */ }
      })();
    }
    // Durable answer: agentMessage with inReplyTo = this request.
    const check = async () => {
      if (all.aborted) return;
      try {
        /** @typedef {{ author?: unknown, data?: unknown, text?: unknown, inReplyTo?: { operationId?: string, author?: unknown } }} FeedMessage */
        const answer = /** @type {{ value?: { activity?: FeedMessage[], messages?: FeedMessage[] } } | null | undefined} */ (await live.query('agentFeed', null));
        const feed = answer?.value;
        const reply = [...(feed?.activity ?? []), ...(feed?.messages ?? [])].find(m => m.inReplyTo?.operationId === operationId
          && String(m.inReplyTo.author).toLowerCase() === mine && String(m.author).toLowerCase() !== mine);
        if (reply) end(parseSuggestionReply(reply));
      } catch { /* retry on the next change */ }
    };
    const offChange = live.onChange?.(() => void check());
    all.addEventListener('abort', () => offChange?.(), { once: true });
    void check();
  });
  const api = {
    get available() { return Boolean(chosen); },
    get agent() { return chosen; },
    /**
     * Ask for suggestions. Resolves [] when no agent is online, on timeout or on any error.
     * @param {SuggestionIntent} [intent]
     * @param {{ signal?: AbortSignal }} [options]
     * @returns {Promise<ParsedSuggestion[]>}
     */
    async request(intent = {}, { signal } = {}) {
      evaluate();
      if (!chosen || typeof session?.command !== 'function') return [];
      const operationId = crypto.randomUUID();
      try {
        const input = suggestionRequest({ ...intent, to: [chosen.key], toHandles: chosen.handle ? [chosen.handle] : undefined, fromHandle, room });
        const waiting = waitForReply(operationId, signal);
        await session.command('agentMessage', input, { operationId });
        return await waiting;
      } catch { return []; }
    },
    /** A manual provider for mountSmartInput / mountFieldEditor. */
    /**
     * @param {SuggestionIntent} [defaults]
     * @returns {SuggestObject}
     */
    provider(defaults = {}) {
      return {
        manual: true,
        get available() { return api.available; },
        get label() { return chosen?.handle ? '@' + chosen.handle : 'your agent'; },
        subscribe: fn => api.subscribe(fn),
        /**
         * @param {SuggestQuery} q
         * @param {{ signal?: AbortSignal }} [options]
         */
        suggest: (q, { signal } = {}) => api.request({ field: q.field, label: q.label, kind: q.kind, partial: q.value, options: q.options, ...defaults,
          ...{ context: { ...(q.context ?? {}), ...(defaults.context ?? {}) } } }, { signal }),
      };
    },
    subscribe(/** @type {(available: boolean, agent: ChosenAgent | null) => unknown} */ fn) { listeners.add(fn); return () => listeners.delete(fn); },
    /** Feed a `watchAgentsPresence` snapshot instead of (or in addition to) the built-in watcher. */
    setPresence(/** @type {Record<string, { handle?: string | null, isPrimary?: boolean, capabilities?: string[], state?: string }> | null | undefined} */ map) {
      for (const [key, a] of Object.entries(map ?? {})) {
        agents.set(key.toLowerCase(), { handle: a.handle ?? '', isPrimary: Boolean(a.isPrimary), capabilities: a.capabilities ?? [],
          state: a.state === 'online' ? 'listening' : a.state === 'offline' || a.state === 'unknown' ? 'stopped' : /** @type {string} */ (a.state) });
      }
      evaluate();
    },
    destroy() { life.abort(); offStatus(); removeEventListener('online', evaluate); removeEventListener('offline', evaluate); listeners.clear(); },
  };
  return api;
}

// ───────────────────────────────────────────────────────────── renderValue
const HEX = /^(?:0x)?[0-9a-f]{16,}$/i;
const ISO = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const IDENTITY_KEY = /(author|signer|owner|member|publickey|public_key|by|actor|user|from)$/i;
const TIME_KEY = /(at|atms|time|date|_at|ms|timestamp|since|until|due|expires?)$/i;
/** Keys that are protocol machinery: kept out of the main view, shown in Developer details. */
export const PROTOCOL_KEYS = /^(?:[$_].*|operationid|opid|op_id|eventid|revision|digest|cursor|signature|sig|nonce|hash|sequence|sessionid|runid|consumerid)$/i;

/**
 * Humane rendering of any value: relative dates, formatted numbers/units, ✓/— booleans, chips
 * for lists, definition lists for objects, short copyable hashes, identity chips for authors.
 * Raw JSON appears only inside a collapsed "Developer details" disclosure.
 * Options: `schema` (JSON Schema; `title`, `format`, `unit`, `enum` + `enumLabels`), `labels` (key → label),
 * `key`, `roster`, `hide` (RegExp of keys to move to Developer details; null shows all), `developer` (true).
 * @param {unknown} value
 * @param {{ schema?: ValueSchema, labels?: Record<string, string>, key?: string, roster?: Roster | null, hide?: RegExp | null, developer?: boolean, depth?: number }} [options]
 * @returns {HTMLElement}
 */
export function renderValue(value, { schema, labels, key, roster, hide = PROTOCOL_KEYS, developer = true, depth = 0 } = {}) {
  const node = render(value, { schema, labels, key, roster, hide, depth });
  if (depth || !developer || value === null || typeof value !== 'object') return node;
  const pre = el('pre');
  const details = el('details.ds-dev', el('summary', icon('code'), 'Developer details'), pre);
  // Serialize lazily, only when someone opens it.
  details.addEventListener('toggle', () => { if (details.open && !pre.textContent) pre.textContent = safeJson(value); });
  return el('div.ds-value', node, details);
}
const safeJson = (/** @type {unknown} */ value) => { try { return JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? String(v) : v), 2); } catch { return String(value); } };
/**
 * @param {unknown} value
 * @param {{ schema?: ValueSchema, labels?: Record<string, string>, key?: string, roster?: Roster | null, hide?: RegExp | null, depth: number }} options
 * @returns {HTMLElement}
 */
function render(value, { schema, labels, key, roster, hide, depth }) {
  const fmt = schema?.format, k = String(key ?? '');
  if (value === null || value === undefined || value === '') return el('span.ds-empty-value', { 'aria-label': 'None' }, '—');
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? el('span.ds-empty-value', '—') : timeAgo(value);
  if (typeof value === 'boolean') return value ? el('span.ds-yes', { 'aria-label': 'Yes', title: 'Yes' }, '✓') : el('span.ds-empty-value', { 'aria-label': 'No', title: 'No' }, '—');
  if (schema?.enum && schema.enumLabels) { const i = schema.enum.indexOf(value); if (i >= 0) return el('span', schema.enumLabels[i]); }
  if (typeof value === 'number' || typeof value === 'bigint') {
    if (fmt === 'date-time' || fmt === 'date' || fmt === 'timestamp' || (TIME_KEY.test(k) && value > 1e11 && value < 1e14)) return timeAgo(Number(value));
    if (fmt === 'duration' || /duration|elapsed/i.test(k)) return el('span.ds-num', formatDuration(Number(value)));
    return el('span.ds-num', formatNumber(Number(value), { unit: schema?.unit ?? schema?.['x-unit'], format: fmt ?? (/bytes$|size$/i.test(k) ? 'bytes' : undefined), currency: schema?.currency }));
  }
  if (typeof value === 'string') {
    const s = value.trim();
    if (fmt === 'date-time' || fmt === 'date' || (ISO.test(s) && !Number.isNaN(Date.parse(s)))) return timeAgo(s);
    if (HEX.test(s) || fmt === 'hash' || fmt === 'identity') {
      const person = /^[0-9a-f]{3904}$/i.test(s) && (IDENTITY_KEY.test(k) || lookupIdentity(s, roster));
      return fmt === 'identity' || person ? identityChip(s, { roster }) : hashChip(s);
    }
    if (/^https?:\/\/\S+$/i.test(s)) { try { const u = new URL(s); return el('a', { href: u.href, target: '_blank', rel: 'noopener noreferrer' }, u.host + (u.pathname === '/' ? '' : u.pathname)); } catch { /* text */ } }
    if (s.length > 280) {
      const p = el('p.ds-clamp', { style: 'margin:0;white-space:pre-wrap' }, s);
      const more = el('button.ds-linkbtn', { type: 'button', onclick: () => { p.classList.toggle('ds-clamp'); more.textContent = p.classList.contains('ds-clamp') ? 'Show more' : 'Show less'; } }, 'Show more');
      return el('div', p, more);
    }
    return el('span', { style: s.includes('\n') ? 'white-space:pre-wrap' : null }, s);
  }
  if (Array.isArray(value)) {
    if (!value.length) return el('span.ds-empty-value', 'None');
    if (value.every(v => v === null || typeof v !== 'object')) {
      const list = el('div.ds-chips');
      const add = (/** @type {unknown[]} */ vs) => vs.forEach(v => list.append(typeof v === 'string' && (HEX.test(v) || ISO.test(v)) ? render(v, { key, roster, depth: depth + 1 }) : el('span.ds-chip', typeof v === 'number' ? formatNumber(v) : String(v ?? '—'))));
      add(value.slice(0, 12));
      if (value.length > 12) list.append(chip(`+${value.length - 12} more`, { onClick: event => { /** @type {Element} */ (event.currentTarget).remove(); add(value.slice(12)); } }));
      return list;
    }
    const rows = el('ul.ds-rows');
    const addRows = (/** @type {unknown[]} */ vs) => vs.forEach(v => rows.append(el('li', render(v, { schema: schema?.items, labels, roster, hide, depth: depth + 1 }))));
    addRows(value.slice(0, 5));
    if (value.length > 5) rows.append(el('li', { style: 'background:none;padding:0' }, el('button.ds-linkbtn', { type: 'button', onclick: event => { /** @type {HTMLElement} */ (/** @type {HTMLElement} */ (event.currentTarget).parentElement).remove(); addRows(value.slice(5)); } }, `Show ${value.length - 5} more`)));
    return rows;
  }
  if (typeof value === 'object') {
    const props = schema?.properties ?? {};
    const entries = Object.entries(value).filter(([name]) => !(hide && hide.test(name)));
    if (!entries.length) return el('span.ds-empty-value', 'No details');
    const dl = el('dl.ds-dl');
    for (const [name, v] of entries) {
      dl.append(el('dt', labels?.[name] ?? props[name]?.title ?? humanize(name)), el('dd', render(v, { schema: props[name], labels, key: name, roster, hide, depth: depth + 1 })));
    }
    if (depth >= 2) return el('details.ds-more', el('summary', `Show ${entries.length} ${entries.length === 1 ? 'detail' : 'details'}`), dl);
    return dl;
  }
  return el('span', String(value));
}
/** "2 h 5 min", "45 s". */
/** @param {number} ms */
export function formatDuration(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60), h = Math.floor(m / 60), d = Math.floor(h / 24);
  return d ? `${d} d ${h % 24} h` : h ? `${h} h ${m % 60} min` : `${m} min`;
}

// ───────────────────────────────────────────────────────────── field editor
/**
 * Derive editor fields from a JSON Schema object (`title`, `description`, `enum` + `enumLabels`,
 * `format: date|date-time|multiline`, `x-unit`, `minimum`, `maximum`, `items.enum` for tags).
 * @param {ValueSchema} [schema]
 * @returns {Field[]}
 */
export function fieldsFromSchema(schema = {}) {
  const required = new Set(schema.required ?? []);
  return Object.entries(schema.properties ?? {}).filter(([name]) => !PROTOCOL_KEYS.test(name)).map(([name, p]) => {
    const type = /** @type {NonNullable<Field['type']>} */ (p.type === 'boolean' ? 'toggle' : p.type === 'number' || p.type === 'integer' ? 'number'
      : p.type === 'array' ? 'tags' : p.enum ? 'choice' : p.format === 'date' ? 'date' : p.format === 'date-time' ? 'datetime'
        : p.format === 'multiline' || (p.maxLength ?? 0) > 200 ? 'multiline' : 'text');
    return { name, type, label: p.title ?? humanize(name), hint: p.description, required: required.has(name), unit: p['x-unit'] ?? p.unit,
      min: p.minimum, max: p.maximum, step: p.type === 'integer' ? 1 : p.multipleOf, maxlength: p.maxLength, pattern: p.pattern,
      options: (p.enum ?? p.items?.enum)?.map((v, i) => ({ value: /** @type {string} */ (v), // chosen values are strings
        label: (p.enumLabels ?? p.items?.enumLabels)?.[i] ?? humanize(v) })) };
  });
}

const todayIso = (offsetDays = 0) => { const d = new Date(Date.now() + offsetDays * 864e5); return new Date(d.getTime() - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 10); };

/**
 * Schema-driven editor with proper controls per type — text, multiline, number (+unit, stepper),
 * date/datetime (+quick chips), choice (segmented ≤ 4 options, else a smart select), toggle,
 * tags — inline validation, suggestion prefill and optional agent suggestions. Never JSON.
 *
 * Field: `{ name, label, type, hint?, help?, required?, placeholder?, unit?, min?, max?, step?, options?,
 *   suggest?: provider[] , prefill?: value | (values) => value, validate?(value, values) → message?, agent?: false }`.
 * Options: `fields` (or `schema`), `value`, `agent` (createAgentSuggestions), `context(values)`, `onChange(values, { valid })`,
 * `onSubmit(values)` (may be async; throw to show an error), `submitLabel`, `cancel: { label, run }`, `draft: { load, save }`.
 * Returns `{ element, values, setValues(v), validate() → boolean, focus(name), destroy() }`.
 * @param {Element} container
 * @param {{
 *   fields?: readonly Field[], schema?: ValueSchema, value?: FieldValues,
 *   agent?: Pick<ReturnType<typeof createAgentSuggestions>, 'provider'> | null,
 *   context?: Record<string, unknown> | ((values: FieldValues) => Record<string, unknown>),
 *   onChange?: (values: FieldValues, state: { valid: boolean }) => unknown,
 *   onSubmit?: (values: FieldValues) => unknown,
 *   submitLabel?: string, cancel?: { label?: string, run?: () => unknown },
 *   draft?: { load?(): FieldValues | null | undefined, save?(values: FieldValues): unknown },
 *   layout?: 'stack' | 'grid',
 * }} [options]
 */
export function mountFieldEditor(container, { fields, schema, value = {}, agent, context, onChange, onSubmit, submitLabel = 'Save', cancel, draft, layout = 'stack' } = {}) {
  const defs = fields ?? fieldsFromSchema(schema);
  let values = { ...value, ...(draft?.load?.() ?? {}) };
  /** @type {Map<string, FieldControl>} */ const controls = new Map();
  /** @type {Map<string, string | null>} */ const errors = new Map();
  const form = el('form.ds-form', { novalidate: true });
  const grid = layout === 'grid' ? el('div.ds-form-grid') : form;
  if (grid !== form) form.append(grid);
  const changed = () => { draft?.save?.(values); onChange?.({ ...values }, { valid: check(false) }); };
  const set = (/** @type {string} */ name, /** @type {unknown} */ v) => { values = { ...values, [name]: v }; controls.get(name)?.clear?.(); changed(); };
  const ctx = (/** @type {string} */ name) => ({ ...(typeof context === 'function' ? context(values) : context ?? {}), editing: name, values: Object.fromEntries(Object.entries(values).filter(([, v]) => v !== '' && v != null)) });
  for (const f of defs) {
    const id = nextId('ds-f'), errId = `${id}-err`;
    const err = el('p.ds-error', { id: errId, hidden: true, role: 'alert' });
    const setErr = (/** @type {string | null} */ msg) => {
      errors.set(f.name, msg);
      if (handle.input) handle.setError ? handle.setError(msg) : null;
      if (!handle.setError) { err.replaceChildren(...(msg ? [icon('alert'), el('span', msg)] : [])); err.hidden = !msg; handle.input?.setAttribute('aria-invalid', String(Boolean(msg))); }
    };
    const providers = [...(f.suggest ?? []), ...(agent && f.agent !== false && ['text', 'multiline', 'tags', 'choice'].includes(f.type ?? 'text') ? [agent.provider({ field: f.name, label: f.label, kind: f.type === 'tags' ? 'tags' : f.type === 'choice' ? 'choice' : 'text', ...(f.agentWant ? { want: f.agentWant } : {}) })] : [])];
    const labelRow = () => el('div.ds-field-label', el('label', { for: id }, f.label, f.required ? null : el('span.ds-optional', ' optional')), f.help ? whatsThis(f.help, { title: f.label }) : null);
    const hint = f.hint ? el('p.ds-hint', f.hint) : null;
    /** @type {Partial<FieldControl>} */
    let handle = {};
    const type = f.type ?? 'text';
    if (type === 'text' || type === 'multiline' || (type === 'choice' && (f.options?.length ?? 0) > 4)) {
      const smart = mountSmartInput(grid, { id, label: f.label, hint: f.hint, help: f.help, required: f.required, placeholder: f.placeholder, multiline: type === 'multiline',
        options: type === 'choice' ? f.options : undefined, strict: type === 'choice', providers, field: f.name, context: () => ctx(f.name), value: /** @type {string} */ (values[f.name] ?? ''), maxlength: f.maxlength,
        onInput: v => set(f.name, v) });
      handle = { input: smart.input, setError: smart.setError, focus: smart.focus, set: v => smart.setValue(/** @type {string} */ (v)), element: smart.element };
    } else if (type === 'number') {
      const input = el('input.ds-input', { id, type: 'number', inputmode: 'decimal', min: f.min, max: f.max, step: f.step ?? 'any', placeholder: f.placeholder, 'aria-describedby': errId });
      input.value = /** @type {string} */ (values[f.name] ?? '');
      const bump = (/** @type {number} */ d) => { const n = (Number(input.value) || 0) + d * (Number(f.step) || 1); input.value = String(f.min != null ? Math.max(f.min, f.max != null ? Math.min(f.max, n) : n) : n); input.dispatchEvent(new Event('input', { bubbles: true })); };
      input.addEventListener('input', () => { setErr(null); set(f.name, input.value === '' ? null : Number(input.value)); });
      const box = f.unit ? el('div.ds-unit', input, el('span', f.unit)) : input;
      const stepper = el('div.ds-stepper', el('button.ds-btn.secondary.round', { type: 'button', 'aria-label': `Decrease ${f.label}`, onclick: () => bump(-1) }, '−'), box,
        el('button.ds-btn.secondary.round', { type: 'button', 'aria-label': `Increase ${f.label}`, onclick: () => bump(1) }, icon('plus')));
      grid.append(el('div.ds-field', labelRow(), stepper, hint, err));
      handle = { input, focus: () => input.focus(), set: v => { input.value = /** @type {string} */ (v ?? ''); } };
    } else if (type === 'date' || type === 'datetime') {
      const input = el('input.ds-input', { id, type: type === 'date' ? 'date' : 'datetime-local', 'aria-describedby': errId });
      input.value = /** @type {string} */ (values[f.name] ?? '');
      input.addEventListener('input', () => { setErr(null); set(f.name, input.value || null); });
      const quick = type === 'date' ? el('div.ds-chips', /** @type {Array<[string, number]>} */ ([['Today', 0], ['Tomorrow', 1], ['In a week', 7]]).map(([l, d]) => chip(l, { onClick: () => { input.value = todayIso(d); input.dispatchEvent(new Event('input', { bubbles: true })); } }))) : null;
      grid.append(el('div.ds-field', labelRow(), input, quick, hint, err));
      handle = { input, focus: () => input.focus(), set: v => { input.value = /** @type {string} */ (v ?? ''); } };
    } else if (type === 'choice') {
      const name = nextId('ds-seg');
      const seg = el('div.ds-seg', { role: 'radiogroup', 'aria-labelledby': `${id}-l` }, /** @type {readonly ChoiceOption[]} */ (f.options).map(o => { // a choice of at most four has options
        const opt = asSuggestion(o);
        const r = el('input', { type: 'radio', name, value: opt.value, checked: values[f.name] === opt.value });
        r.addEventListener('change', () => { setErr(null); set(f.name, opt.value); });
        return el('label', r, opt.icon ? glyph(opt.icon) : null, opt.label);
      }));
      grid.append(el('div.ds-field', el('span.ds-field-label', { id: `${id}-l` }, f.label, f.help ? whatsThis(f.help, { title: f.label }) : null), seg, hint, err));
      handle = { input: seg, focus: () => /** @type {HTMLElement | null} */ (seg.querySelector('input:checked') ?? seg.querySelector('input'))?.focus(), set: v => seg.querySelectorAll('input').forEach(r => { r.checked = r.value === v; }) };
    } else if (type === 'toggle') {
      const input = el('input.ds-switch', { id, type: 'checkbox', role: 'switch', checked: Boolean(values[f.name]) });
      input.addEventListener('change', () => set(f.name, input.checked));
      grid.append(el('div.ds-field', el('label.ds-switch-row', { for: id }, el('span', el('span.ds-field-label', f.label), f.hint ? el('span.ds-hint', { style: 'display:block' }, f.hint) : null), input), err));
      handle = { input, focus: () => input.focus(), set: v => { input.checked = Boolean(v); } };
    } else if (type === 'tags') {
      const box = el('div.ds-tags');
      const current = () => /** @type {string[]} */ (Array.isArray(values[f.name]) ? values[f.name] : []);
      const paint = () => { smart.input.placeholder = current().length ? '' : f.placeholder ?? 'Add a tag'; box.querySelectorAll(':scope > .ds-chip').forEach(n => n.remove()); box.prepend(...current().map(t => chip(t, { onRemove: () => { set(f.name, current().filter(x => x !== t)); paint(); smart.refresh(); } }))); };
      const add = (/** @type {unknown} */ raw) => { const tags = String(raw).split(',').map(norm).filter(Boolean); if (!tags.length) return; set(f.name, [...new Set([...current(), ...tags])]); paint(); smart.setValue(''); };
      const exclude = (/** @type {SuggestProvider} */ p) => (/** @type {SuggestQuery} */ q) => { const r = typeof p === 'function' ? p(q) : p.suggest(q); return Promise.resolve(r).then(list => /** @type {readonly SuggestionLike[]} */ (list ?? []).filter(s => !current().includes(asSuggestion(s).value))); };
      const smart = mountSmartInput(null, { id, placeholder: f.placeholder ?? 'Add a tag', providers: [...(f.options ? [exclude(localSuggestions(f.options))] : []), ...providers.map(p => (p.manual ? p : exclude(p)))],
        field: f.name, context: () => ctx(f.name), chips: 'always', compact: true, onPick: s => add(s.value), onSubmit: v => add(v) });
      smart.input.removeAttribute('aria-label'); // labelled by the field's <label for>
      /** @type {HTMLElement} */ (smart.input).addEventListener('keydown', event => {
        if (event.key === ',') { event.preventDefault(); add(smart.input.value); }
        if (event.key === 'Backspace' && !smart.input.value && current().length) { set(f.name, current().slice(0, -1)); paint(); }
      });
      // Both are part of the smart input's own markup.
      const control = /** @type {PageElement} */ (smart.element.querySelector('.ds-control')), row = /** @type {PageElement} */ (smart.element.querySelector('.ds-suggestions'));
      box.append(control); box.addEventListener('click', event => { if (event.target === box) smart.focus(); });
      const tagLabel = labelRow(), suggestBtn = control.querySelector('.ds-suggest-btn');
      if (suggestBtn) { tagLabel.append(suggestBtn); control.classList.remove('has-action'); }
      grid.append(el('div.ds-field', tagLabel, box, row, hint, err));
      paint();
      handle = { input: smart.input, focus: smart.focus, set: () => paint() };
    }
    // Prefill: offer, never impose.
    const pre = typeof f.prefill === 'function' ? f.prefill(values) : f.prefill;
    if (pre != null && (values[f.name] == null || values[f.name] === '') && handle.element) {
      const row = handle.element.querySelector('.ds-suggestions');
      const offer = chip(`Use “${pre}”`, { tone: 'suggest', icon: 'sparkle', onClick: () => { handle.set?.(pre); set(f.name, pre); offer.remove(); } });
      row?.after(el('div.ds-chips', offer));
    }
    handle.clear = () => { if (errors.get(f.name)) setErr(null); };
    handle.check = () => {
      const v = values[f.name];
      const empty = v == null || v === '' || (Array.isArray(v) && !v.length);
      let msg = null;
      if (f.required && empty) msg = f.requiredMessage ?? (type === 'choice' ? 'Pick one to continue.' : type === 'tags' ? 'Add at least one to continue.' : 'This one’s needed — fill it in to continue.');
      else if (!empty && type === 'number' && f.min != null && /** @type {number} */ (v) < f.min) msg = `Use ${f.min}${f.unit ? ' ' + f.unit : ''} or more.`;
      else if (!empty && type === 'number' && f.max != null && /** @type {number} */ (v) > f.max) msg = `Use ${f.max}${f.unit ? ' ' + f.unit : ''} or less.`;
      else if (!empty && f.pattern && !new RegExp(f.pattern).test(/** @type {string} */ (v))) msg = f.patternMessage ?? 'That doesn’t look quite right.';
      else if (!empty && type === 'choice' && f.options && !f.options.some((/** @type {ChoiceOption} */ o) => asSuggestion(o).value === v)) msg = 'Pick one of the options.';
      else if (f.validate) msg = f.validate(v, values) || null;
      return msg;
    };
    handle.setErr = setErr;
    controls.set(f.name, /** @type {FieldControl} */ (handle)); // every type above sets `focus` and `set`
  }
  function check(show = true) {
    let ok = true;
    /** @type {string | null} */ let first = null;
    for (const [name, h] of controls) { const msg = h.check(); if (msg) { ok = false; first ??= name; } if (show) h.setErr(msg); }
    if (show && first) controls.get(first)?.focus();
    return ok;
  }
  const status = el('span.ds-saved', { role: 'status' });
  const submit = el('button.ds-btn', { type: 'submit' }, submitLabel);
  if (onSubmit || cancel) form.append(el('div.ds-form-actions', onSubmit ? submit : null, cancel ? el('button.ds-btn.ghost', { type: 'button', onclick: cancel.run }, cancel.label ?? 'Cancel') : null, status));
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!onSubmit || !check(true)) return;
    submit.disabled = true; status.textContent = 'Saving…';
    try { await onSubmit({ ...values }); status.textContent = ''; } catch (error) { status.textContent = /** @type {{ userMessage?: string } | null | undefined} */ (error)?.userMessage ?? 'Couldn’t save that. Your changes are still here.'; } finally { submit.disabled = false; }
  });
  for (const [name, h] of controls) h.element?.addEventListener('focusout', () => { if (values[name] != null && values[name] !== '') h.setErr(h.check()); });
  container.append(form);
  return {
    element: form,
    get values() { return { ...values }; },
    setValues(/** @type {FieldValues} */ next) { values = { ...values, ...next }; for (const [name, h] of controls) if (name in next) h.set(next[name]); },
    validate: () => check(true),
    focus(/** @type {string | undefined} */ name = undefined) { (name ? controls.get(name) : controls.values().next().value)?.focus(); },
    destroy() { form.remove(); },
  };
}
