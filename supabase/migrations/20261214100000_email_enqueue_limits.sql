-- Per-caller and global caps on public transactional email enqueues, plus a
-- provider cooldown scoped to the transactional queue so public inquiry
-- traffic cannot pause auth email.

CREATE TABLE IF NOT EXISTS public.email_enqueue_rate_limits (
  bucket TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket, window_start)
);

CREATE INDEX IF NOT EXISTS idx_email_enqueue_rate_limits_window
  ON public.email_enqueue_rate_limits(window_start);

GRANT ALL ON public.email_enqueue_rate_limits TO service_role;

ALTER TABLE public.email_enqueue_rate_limits ENABLE ROW LEVEL SECURITY;

DO $$ BEGIN
  CREATE POLICY "Service role can manage enqueue rate limits"
    ON public.email_enqueue_rate_limits FOR ALL
    USING (auth.role() = 'service_role')
    WITH CHECK (auth.role() = 'service_role');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Atomically counts one request against `p_bucket` in the current fixed window
-- and returns whether it is within `p_max_requests`.
CREATE OR REPLACE FUNCTION public.claim_email_enqueue_slot(
  p_bucket TEXT,
  p_window_seconds INT,
  p_max_requests INT
)
RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  current_window TIMESTAMPTZ;
  new_count INTEGER;
BEGIN
  IF p_window_seconds IS NULL OR p_window_seconds <= 0 OR p_max_requests IS NULL OR p_max_requests < 0 THEN
    RETURN FALSE;
  END IF;

  current_window := to_timestamp(
    floor(extract(epoch FROM now()) / p_window_seconds) * p_window_seconds
  );

  INSERT INTO public.email_enqueue_rate_limits AS r (bucket, window_start, request_count)
  VALUES (p_bucket, current_window, 1)
  ON CONFLICT (bucket, window_start)
  DO UPDATE SET request_count = r.request_count + 1
  RETURNING r.request_count INTO new_count;

  IF random() < 0.01 THEN
    DELETE FROM public.email_enqueue_rate_limits
    WHERE window_start < now() - interval '1 day';
  END IF;

  RETURN new_count <= p_max_requests;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.claim_email_enqueue_slot(TEXT, INT, INT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.claim_email_enqueue_slot(TEXT, INT, INT) TO service_role;

DO $$ BEGIN
  ALTER TABLE public.email_send_state ADD COLUMN transactional_retry_after_until TIMESTAMPTZ;
EXCEPTION WHEN duplicate_column THEN NULL;
END $$;
