import { type LogPrincipalIdentity, type LogServiceApi, type OpenLogApplicationOptions } from "@chronolog/peer-session";
import { type Served } from "./remote.js";
/** What this device keeps for one page's money. */
type BytesStore = OpenLogApplicationOptions["store"];
export type MoneyStore = BytesStore & Required<Pick<BytesStore, "compareAndSwap">> & {
    close?(): void;
};
export interface MoneyWorkerOptions extends Pick<OpenLogApplicationOptions, "sandbox" | "builtins" | "syncIntervalMs"> {
    /** Opens a store by name, and deletes those whose name starts so. Default: the browser's IndexedDB. */
    stores?: {
        open(name: string): Promise<MoneyStore>;
        drop(prefix: string): Promise<void>;
    };
    /** Default: over HTTPS. */
    connect?(service: string): LogServiceApi;
    fetch?: typeof fetch;
}
export interface MoneyWorker extends Served {
    close(): Promise<void>;
}
/**
 * What a page's Worker serves for `pageMoney` in its tabs: `money()` over a copy of the ledger that
 * this device checks itself, with a key that never leaves the Worker.
 */
export declare function moneyWorker(options?: MoneyWorkerOptions): MoneyWorker;
/**
 * The key of this place, made the first time. Two tabs may both make one: the first that is kept counts.
 * TODO(chronolog-ledger, Spec 14 §4.1): with its daily key, the counter and the end of its chain beside it.
 * None of them ever goes into an export, and a store that was restored from a copy takes a new card first.
 */
export declare function keyIn(store: MoneyStore): Promise<LogPrincipalIdentity>;
export {};
