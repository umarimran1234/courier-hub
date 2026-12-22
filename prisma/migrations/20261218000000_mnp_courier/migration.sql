-- M&P. The label may already be present when the enum was updated outside this migration.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_enum e
    JOIN pg_type t ON e.enumtypid = t.oid
    WHERE t.typname = 'Courier' AND e.enumlabel = 'MNP'
  ) THEN
    ALTER TYPE "Courier" ADD VALUE 'MNP';
  END IF;
END $$;
