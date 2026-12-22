
-- Copy existing note text into the new content column.
-- Only update rows where content is missing.
UPDATE notes
SET content = body
WHERE content IS NULL;
