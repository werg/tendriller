export interface Session { readonly extensions: { call(name: string, args: unknown[]): Promise<unknown>; subscribe(tell: (message: unknown) => void): () => void } }
export type PackId = 'mui' | 'radix-tailwind' | 'safe-mode'
export interface ShowOptions { readonly pack?: PackId }
/** Draws the app that the page's Worker has. The answer takes it away again. */
export function showVerified(element: Element, session: Session, options?: ShowOptions): Promise<() => void>
