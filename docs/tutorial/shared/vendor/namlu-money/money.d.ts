import { type AllowanceState, type AllowanceTerms, type Balance, type HoldState, type MoneyCalls, type MoneyInfo, type PaymentState } from "./calls.js";
/** When something is over. */
export type Settled = "final" | "refused" | "declined" | "expired";
export interface Payment extends PaymentState {
    /** Resolves when the payment can no longer change. */
    settled(options?: {
        signal?: AbortSignal;
    }): Promise<Payment>;
    /** The same payment as it is now. */
    refresh(): Promise<Payment>;
    /** Proof for the payee, or null while there is none. */
    receipt(): Promise<string | null>;
}
export interface Hold extends HoldState {
    settled(options?: {
        signal?: AbortSignal;
    }): Promise<Hold>;
    refresh(): Promise<Hold>;
    /** The payee keeps this much; the rest returns to the payer. Without an amount, all of it. */
    capture(amount?: number): Promise<Hold>;
    /** The payee gives it back early, or anyone returns it after its time. */
    release(): Promise<Hold>;
}
export interface Allowance extends AllowanceState {
    settled(options?: {
        signal?: AbortSignal;
    }): Promise<Allowance>;
    refresh(): Promise<Allowance>;
    /** Ends it, with everything passed on from it. */
    revoke(): Promise<Allowance>;
}
/** An account, or a name the ledger's side can look up (`@ben`). */
export type Party = string;
type When = number | Date;
export interface Money {
    info(): Promise<MoneyInfo>;
    balance(): Promise<Balance>;
    /** The account behind a name, or behind the id a Space's rows carry: to see whether a hold is from or for them. */
    account(party: Party): Promise<string>;
    /**
     * Answers as soon as the ledger here took it. Pass an `id` of your own (an order number, say) and
     * send the same again after any failure: it is paid at most once.
     */
    pay(p: {
        to: Party;
        amount: number;
        id?: string;
    }): Promise<Payment>;
    payment(id: string): Promise<Payment | null>;
    /** Sets money aside for `to`, who captures it until then. */
    hold(p: {
        to: Party;
        amount: number;
        until: When;
        id?: string;
    }): Promise<Hold>;
    findHold(id: string): Promise<Hold | null>;
    /** The open holds from and for this account. */
    holds(): Promise<Hold[]>;
    /** Lets another key spend from this account, within limits the ledger counts. */
    allow(p: Omit<AllowanceTerms, "start" | "until" | "recipients"> & {
        start?: When;
        until?: When;
        recipients?: Party[];
        id?: string;
    }): Promise<Allowance>;
    /** The allowances given by this account, and those this key may use. */
    allowances(): Promise<Allowance[]>;
    /** Calls back after every change, and once at the start. Returns how to stop. */
    onChange(listener: () => void): () => void;
}
/** The calls people write, over any way to reach a ledger. */
export declare function money(calls: MoneyCalls): Money;
export {};
