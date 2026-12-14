-- The page log's authority version as the Worker last committed it: the page object's relay
-- reloads its copy of the log's head when a forwarded request names another
ALTER TABLE tendrils ADD COLUMN authority_mark TEXT;
