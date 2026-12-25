export interface Session { readonly extensions: { call(name: string, args: unknown[]): Promise<unknown>; subscribe(tell: (message: unknown) => void): () => void } }
/** Draws the app that the page's Worker has. The answer takes it away again. */
export function showVerified(element: Element, session: Session): Promise<() => void>
