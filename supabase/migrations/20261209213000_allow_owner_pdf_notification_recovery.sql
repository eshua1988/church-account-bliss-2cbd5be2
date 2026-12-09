-- The owner can restore historical notification cards from the independent
-- PDF archive even while an Edge Function is temporarily unavailable.
DROP POLICY IF EXISTS "Users can restore their own PDF notifications" ON public.notifications;

CREATE POLICY "Users can restore their own PDF notifications"
  ON public.notifications
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = user_id);
