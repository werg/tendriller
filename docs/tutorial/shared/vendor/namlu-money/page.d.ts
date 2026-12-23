import { type AllowanceTerms } from "./calls.js";
import { type Money } from "./money.js";
import { type Call } from "./remote.js";
export * from "./calls.js";
export * from "./money.js";
/** Ku in a page. The page's Worker holds the key and the ledger (`moneyWorker`); a tab only asks it. */
/** A ledger as Namlu's `/.well-known/namlu.json` lists it under `money`. */
export interface MoneyLedger {
    name: string;
    ledger: {
        logId: string;
        domain: string;
    };
    /** The unit's id on that ledger, and its decimals. */
    unit: string;
    decimals: number;
    /** Where the ledger's log is served. */
    service: string;
}
/** Whose money a call is about. */
export interface Whose {
    /** Namlu's address, and which connection to it: `connection` in the token answer. */
    namlu: string;
    connection: string;
    /** The Space. Each has an account and a key of its own, so that nobody can tell they are one person's. */
    space: string;
    money: MoneyLedger;
    token?: string;
}
/** What a page asks to spend by itself. */
export type Offer = Pick<AllowanceTerms, "perPayment" | "perDay" | "total"> & {
    /** For how long: 1 to 90. */
    days: number;
    /** For a click on the very button that asks for this: ask anew although they said no, stopped it, or its total is used up. */
    again?: boolean;
};
export interface Offered {
    /**
     * - `approval`: open `approveUrl` in a window.
     * - `signed`: they allowed it, and as far as this device knows the page may spend.
     * - `declined`: they said no.
     * - `stopped`: they allowed it and ended it since.
     * - `used_up`: they allowed it and its total is spent.
     */
    status: "approval" | "signed" | "declined" | "stopped" | "used_up";
    approveUrl?: string;
}
export interface PageMoney extends Money {
    /**
     * Asks the person to let this page spend by itself, in Namlu's window. The same terms are answered
     * once, until their time is over: whoever said no isn't asked again at every visit, unless the page
     * says `again`. A question that nobody answered for a day is asked anew.
     */
    offer(terms: Offer): Promise<Offered>;
}
export interface PageMoneyOptions {
    /** Calls a method of the page's Worker: `(name, args) => session.extensions.call(name, args)`. */
    call: Call;
    /** Asked at every call, so that the next person to connect never meets the last one's money. */
    whose: Omit<Whose, "token"> | (() => Promise<Omit<Whose, "token">>);
    /** The page's access token, and another one after `rejected` was refused. */
    token(rejected?: string): Promise<string>;
}
export declare function pageMoney({ call, whose, token }: PageMoneyOptions): PageMoney;
/** What the Worker serves by name, with who may use each. For a page that loads `moneyWorker` when it is first needed. */
export declare const MONEY_ACCESS: Readonly<Record<string, "read" | "write">>;
/** After the page was disconnected: deletes the keys and copies this device has for that connection. Whatever they could still spend, they can't any more. */
export declare const forgetMoney: (call: Call, connection: string) => Promise<void>;
