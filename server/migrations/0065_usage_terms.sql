-- What a month's usage is billed by: the account's plan, allowances and pay-as-you-go choice while the
-- month runs. The row follows the account until the month ends (UTC) and then keeps what it had, so the
-- last of a month's overage can be reported in the next one. `plan` NULL: a month from before this was
-- recorded, which is not billed any further.
ALTER TABLE usage_periods ADD COLUMN plan TEXT;
ALTER TABLE usage_periods ADD COLUMN payg_enabled INTEGER NOT NULL DEFAULT 0 CHECK (payg_enabled IN (0, 1));
ALTER TABLE usage_periods ADD COLUMN payg_spend_cap_cents INTEGER;
ALTER TABLE usage_periods ADD COLUMN media_bytes_cap INTEGER;
ALTER TABLE usage_periods ADD COLUMN mcp_call_cap INTEGER;
ALTER TABLE usage_periods ADD COLUMN cloud_agent_turn_cap INTEGER;
UPDATE usage_periods SET (plan, payg_enabled, payg_spend_cap_cents, media_bytes_cap, mcp_call_cap, cloud_agent_turn_cap) =
  (SELECT plan, payg_enabled, payg_spend_cap_cents, media_bytes_cap, mcp_call_cap, cloud_agent_turn_cap FROM accounts WHERE id = usage_periods.account_id)
  WHERE period = strftime('%Y-%m', 'now');
CREATE INDEX usage_periods_payg ON usage_periods(period, account_id) WHERE payg_enabled = 1;

CREATE TRIGGER usage_period_terms AFTER INSERT ON usage_periods BEGIN
  UPDATE usage_periods SET (plan, payg_enabled, payg_spend_cap_cents, media_bytes_cap, mcp_call_cap, cloud_agent_turn_cap) =
    (SELECT plan, payg_enabled, payg_spend_cap_cents, media_bytes_cap, mcp_call_cap, cloud_agent_turn_cap FROM accounts WHERE id = NEW.account_id)
    WHERE account_id = NEW.account_id AND period = NEW.period;
END;
CREATE TRIGGER account_terms_changed AFTER UPDATE OF plan, payg_enabled, payg_spend_cap_cents, media_bytes_cap, mcp_call_cap, cloud_agent_turn_cap ON accounts BEGIN
  UPDATE usage_periods SET plan = NEW.plan, payg_enabled = NEW.payg_enabled, payg_spend_cap_cents = NEW.payg_spend_cap_cents,
    media_bytes_cap = NEW.media_bytes_cap, mcp_call_cap = NEW.mcp_call_cap, cloud_agent_turn_cap = NEW.cloud_agent_turn_cap
    WHERE account_id = NEW.id AND period = strftime('%Y-%m', 'now');
END;
