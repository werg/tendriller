-- Every metered call moved its row in an index that also held the time of the call, a second billed
-- write. Queries only ask for a period.
DROP INDEX IF EXISTS usage_periods_period;
CREATE INDEX usage_periods_period ON usage_periods(period);
