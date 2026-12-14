-- Accounts that chose a Personal Home before access_mode existed (0020) have Home access.
-- The Worker inferred this from home_tendrils on every read; it now reads the stored mode only.
UPDATE accounts SET access_mode = 'unified'
WHERE access_mode IS NULL AND id IN (
  SELECT h.scope_id FROM home_tendrils h JOIN tendrils t ON t.id = h.tendril_id WHERE h.scope_kind = 'account'
);
