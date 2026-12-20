-- feedback.ts bounds each author's reports per hour with one counting insert.
CREATE INDEX IF NOT EXISTS idx_agent_feedback_author_created ON agent_feedback(author, created_at);
