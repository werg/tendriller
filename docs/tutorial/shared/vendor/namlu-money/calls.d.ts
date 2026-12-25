/**
 * What `money()` needs from wherever the ledger is: plain values in and out, so the same calls cross
 * a page's Worker, a process or a network. `ledgerMoney` answers them on a ledger; `remoteMoney`
 * passes them on.
 *
 * Accounts, transactions, holds and allowances are named by 64 hex characters. Amounts are whole
 * numbers of the unit's smallest part. Times are milliseconds since 1970.
 */
/**
 * - `approval`: waits for the person in Namlu's window (`approveUrl`).
 * - `waiting`: it is signed, and the ledger here has not taken it so far; `reason` says why, if it said no.
 *   It can still happen until the ledger is a minute further on, so don't pay again under another id.
 * - `accepted`: the ledger here took it, and it may still change.
 * - `final`: it can no longer change. Ship goods now.
 * - `refused`: it did not happen and never will. `reason` says why.
 * - `declined`: the person said no in Namlu's window.
 * - `expired`: nobody answered there within a day.
 */
export type Status = "approval" | "waiting" | "accepted" | "final" | "refused" | "declined" | "expired";
export interface Standing {
    status: Status;
    /** Why it was refused; or, while `waiting`, why the ledger refuses it as things stand here. */
    reason?: string;
    approveUrl?: string;
    /** What the person was asked about a hold or an allowance that is there already. Pass it on to follow the answer. */
    question?: string;
}
export interface PaymentState extends Standing {
    /** The command id: the same id is the same payment, however often it is sent. */
    id: string;
    /** Whose account pays. Null while the person has none: their first signature makes it. */
    from: string | null;
    to: string;
    amount: number;
    /** The transaction, once there is one. */
    tx?: string;
}
export interface HoldState extends Standing {
    /** The command id it was placed under. */
    command?: string;
    /** The hold itself, once there is one. */
    id?: string;
    from: string | null;
    to: string;
    amount: number;
    /** Until then only the payee decides; afterwards it can only go back to the payer. */
    until: number;
    /** What it is for: `holdReference` of what the payer named. Null when whoever placed it said nothing. */
    reference: string | null;
    /** Still waiting to be captured or returned. */
    open: boolean;
    /** Once it is closed, where known: how much the payee kept. */
    captured?: number;
    /** Set when `amount` is too large to count exactly and the largest number stands for it. Never with ku. */
    inexact?: true;
}
export interface AllowanceTerms {
    /** The key that may spend. */
    who: string;
    perPayment?: number;
    /** In any one day, counted from midnight UTC. */
    perDay?: number;
    /** In any other stretch of time (`length` in milliseconds), counted in a row from 1970. An allowance has this or `perDay`. */
    perPeriod?: {
        amount: number;
        length: number;
    };
    total?: number;
    /** Not before then. */
    start?: number;
    until?: number;
    /** Payable to these accounts only. */
    recipients?: string[];
}
export interface AllowanceState extends AllowanceTerms, Standing {
    command?: string;
    id?: string;
    from: string | null;
    /** The allowance it was passed on from. What is spent by this one counts there too, and it ends with it. */
    parent?: string;
    /** Set when it covers other units too: their ids. Its amounts count all of them together. */
    units?: string[];
    revoked: boolean;
    /** Spent so far, counted only when there is a `total`; and in the present day or period, only when there is a limit for one. */
    used: number;
    usedInPeriod: number;
    /** Set when a limit or what is spent is too large to count exactly and the largest number stands for it. Never with ku. */
    inexact?: true;
}
export interface Balance {
    /** What can be spent now. */
    available: number;
    /** Set aside from this account by holds. */
    held: number;
    /** Set aside for this account by others' holds, not captured yet. */
    owed: number;
    /** False while any of this may still change. */
    final: boolean;
    /** Set when an amount is too large to count exactly and the largest number stands for it. Never with ku. */
    inexact?: true;
}
export interface MoneyInfo {
    /** The ledger: log id and domain. */
    ledger: {
        logId: string;
        domain: string;
    };
    /** The unit's id on that ledger. */
    unit: string;
    decimals: number;
    /** This key, and the account it spends from. They differ when it spends by an allowance. A person has no account (null) before they first sign something. */
    key: string;
    account: string | null;
}
export interface MoneyCalls {
    info(): Promise<MoneyInfo>;
    /** The account behind a name, such as `@ben`. */
    resolve(party: string): Promise<string>;
    balance(account?: string): Promise<Balance>;
    /** An id someone passed is a retry until shown otherwise. */
    pay(p: {
        to: string;
        amount: number;
        id: string;
        retry: boolean;
    }): Promise<PaymentState>;
    payment(id: string): Promise<PaymentState | null>;
    hold(p: {
        to: string;
        amount: number;
        until: number;
        reference: string;
        id: string;
        retry: boolean;
    }): Promise<HoldState>;
    /** By its id or the command id it was placed under. With a question: how that stands. */
    findHold(id: string, question?: string): Promise<HoldState | null>;
    /** The open ones. With a reference: all that carry it, also those that were closed unless `open`. */
    holds(reference?: string, open?: boolean): Promise<HoldState[]>;
    capture(hold: string, amount: number): Promise<HoldState>;
    /** The payee gives it back early, or anyone returns it after its time. */
    release(hold: string): Promise<HoldState>;
    allow(terms: AllowanceTerms & {
        id: string;
        retry: boolean;
    }): Promise<AllowanceState>;
    findAllowance(id: string, question?: string): Promise<AllowanceState | null>;
    allowances(): Promise<AllowanceState[]>;
    revoke(allowance: string): Promise<AllowanceState>;
    /** Proof of a payment, to check without this ledger or Namlu (`checkReceipt`). */
    receipt(id: string): Promise<string | null>;
    /** Answers with the ledger's version once it is not `since`, or after a while with the same one. */
    changed(since: string | null): Promise<string>;
}
/** A call that could not be answered at all; a payment that failed is a `refused` one instead. */
export declare class MoneyError extends Error {
    readonly code: string;
    constructor(code: string, message: string);
}
