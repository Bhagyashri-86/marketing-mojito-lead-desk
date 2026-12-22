
-- Keep all existing leads, but clear duplicate submission IDs
-- from older records before creating the unique index.
UPDATE leads
SET submission_id = NULL
WHERE submission_id IS NOT NULL
  AND submission_id <> ''
  AND id NOT IN (
    SELECT MIN(id)
    FROM leads
    WHERE submission_id IS NOT NULL
      AND submission_id <> ''
    GROUP BY submission_id
  );

-- Prevent future duplicate submissions.
CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_submission_id
ON leads(submission_id)
WHERE submission_id IS NOT NULL AND submission_id <> '';
