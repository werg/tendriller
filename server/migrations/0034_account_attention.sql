-- What waits for a person across their pages ("Needs you" on Home): an ask for people, a mention
-- or a reply, by page. Content-free: the kind and a count, never the message. The host already
-- learns this when it sends the matching Web Push; the row is cleared when the person opens the
-- page's conversation.
CREATE TABLE account_attention (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  page_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('ask', 'mention', 'reply')),
  count INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, page_id)
);
CREATE INDEX account_attention_recent ON account_attention(account_id, updated_at);
