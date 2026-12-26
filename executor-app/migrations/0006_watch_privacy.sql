-- A later opt-in must not attach text to an older metadata-only event.
ALTER TABLE watcher_events ADD COLUMN include_message_text INTEGER NOT NULL DEFAULT 0 CHECK (include_message_text IN (0, 1));
UPDATE watcher_events SET include_message_text = 1 WHERE watcher_id IN (SELECT id FROM watchers WHERE include_message_text = 1);
UPDATE watcher_events SET messages_text = NULL WHERE include_message_text = 0;
