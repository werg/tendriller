import { type MoneyCalls } from "./calls.js";
/** Methods by name, with who may use each. */
export interface Served {
    methods: Record<string, (...args: never[]) => unknown>;
    access: Record<string, "read" | "write">;
}
export type Call = (name: string, args: readonly unknown[]) => Promise<unknown>;
/**
 * The calls as methods a page's Worker serves (`money.pay`), with who may use each: a tab that only
 * reads can't pay. `which` is whatever the other end says with every call about whose money it means,
 * so that a Worker that started again knows all it needs.
 */
export declare function serveMoney<W>(open: (which: W) => MoneyCalls | Promise<MoneyCalls>, prefix?: string): Served;
/** The calls, answered wherever `call` takes them: `session.extensions.call` in a page, a message port, a request. */
export declare function remoteMoney(call: Call, which?: unknown, prefix?: string): MoneyCalls;
/** One call, with its error as it was. */
export declare function remotely(call: Call, name: string, args: readonly unknown[]): Promise<unknown>;
