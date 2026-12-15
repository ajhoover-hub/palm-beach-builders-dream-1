-- Suppression rows are now matched by canonical mailbox key (see
-- supabase/functions/_shared/email-address.ts): trimmed, lowercased, plus-tag
-- removed, and for gmail.com / googlemail.com dots removed. Add a canonical row
-- for every existing row stored under an alias. suppressed_emails is
-- append-only, so the original rows are left in place.
INSERT INTO public.suppressed_emails (email, reason, metadata, created_at)
SELECT DISTINCT ON (canonical.key) canonical.key, canonical.reason, canonical.metadata, canonical.created_at
FROM (
  SELECT
    CASE
      WHEN parts.domain IN ('gmail.com', 'googlemail.com')
        THEN replace(split_part(parts.local, '+', 1), '.', '') || '@gmail.com'
      ELSE split_part(parts.local, '+', 1) || '@' || parts.domain
    END AS key,
    parts.reason,
    parts.metadata,
    parts.created_at,
    parts.email
  FROM (
    SELECT
      email,
      reason,
      metadata,
      created_at,
      split_part(lower(btrim(email)), '@', 1) AS local,
      split_part(lower(btrim(email)), '@', 2) AS domain
    FROM public.suppressed_emails
    WHERE lower(btrim(email)) LIKE '%_@_%'
      AND lower(btrim(email)) NOT LIKE '%@%@%'
  ) AS parts
) AS canonical
WHERE canonical.key <> canonical.email
  AND canonical.key NOT LIKE '@%'
ORDER BY canonical.key, canonical.created_at
ON CONFLICT (email) DO NOTHING;
