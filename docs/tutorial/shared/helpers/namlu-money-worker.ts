// The Worker's half: the keys and the ledger. About 530 kB, so `page-worker.mjs` loads it when a page first uses money.
export * from '../vendor/namlu-money/worker.js';
