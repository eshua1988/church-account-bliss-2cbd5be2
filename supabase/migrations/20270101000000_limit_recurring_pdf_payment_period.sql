-- Limit recurring payments to the inclusive end date. Existing reminders without an end date continue unchanged.
CREATE OR REPLACE FUNCTION public.process_due_reminders()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  item public.reminders%ROWTYPE;
  next_at timestamptz;
  scheduled_at timestamptz;
  payment_date date;
  payment_repeat text;
  payment_end date;
  source_entry_id uuid;
  processed integer := 0;
BEGIN
  FOR item IN
    SELECT * FROM public.reminders
    WHERE closed_at IS NULL AND recurring_pdf IS NOT NULL
  LOOP
    payment_date := COALESCE(NULLIF(item.recurring_pdf->>'payment_start_date', '')::date, item.reminder_date);
    payment_repeat := COALESCE(NULLIF(item.recurring_pdf->>'payment_repeat', ''), item.repeat);
    payment_end := NULLIF(item.recurring_pdf->>'payment_end_date', '')::date;
    source_entry_id := NULLIF(item.recurring_pdf->>'source_entry_id', '')::uuid;
    IF payment_date IS NULL OR source_entry_id IS NULL THEN CONTINUE; END IF;

    WHILE payment_date <= CURRENT_DATE AND (payment_end IS NULL OR payment_date <= payment_end) LOOP
      INSERT INTO public.recurring_pdf_payment_occurrences (reminder_id, scheduled_for, amount, currency)
      VALUES (item.id, payment_date, (item.recurring_pdf->>'amount')::numeric, COALESCE(NULLIF(item.recurring_pdf->>'currency', ''), 'PLN'))
      ON CONFLICT (reminder_id, scheduled_for) DO NOTHING;
      payment_date := CASE payment_repeat
        WHEN 'weekly' THEN payment_date + interval '1 week'
        WHEN 'monthly' THEN payment_date + interval '1 month'
        WHEN 'yearly' THEN payment_date + interval '1 year'
        ELSE NULL
      END;
      EXIT WHEN payment_date IS NULL;
    END LOOP;

    IF payment_end IS NOT NULL THEN
      DELETE FROM public.recurring_pdf_payment_occurrences
      WHERE reminder_id = item.id AND scheduled_for > payment_end;
    END IF;

    UPDATE public.pdf_archive_entries
    SET amount = COALESCE((SELECT SUM(amount) FROM public.recurring_pdf_payment_occurrences WHERE reminder_id = item.id), 0)
    WHERE id = source_entry_id AND user_id = item.user_id;
  END LOOP;

  FOR item IN
    SELECT * FROM public.reminders
    WHERE closed_at IS NULL AND next_notification_at IS NOT NULL AND next_notification_at <= now()
    ORDER BY next_notification_at
    FOR UPDATE SKIP LOCKED
  LOOP
    INSERT INTO public.notifications (user_id, title, message, type, is_read, metadata)
    VALUES (item.user_id, 'Напоминание: ' || item.full_name, item.message, 'reminder_alert', false,
      jsonb_build_object('reminder_id', item.id, 'contact', item.contact, 'scheduled_for', item.next_notification_at));
    scheduled_at := item.next_notification_at;
    next_at := CASE item.repeat
      WHEN 'once' THEN NULL
      WHEN 'weekly' THEN scheduled_at + interval '1 week'
      WHEN 'monthly' THEN scheduled_at + interval '1 month'
      WHEN 'yearly' THEN scheduled_at + interval '1 year'
      ELSE NULL
    END;
    WHILE next_at IS NOT NULL AND next_at <= now() LOOP
      next_at := CASE item.repeat
        WHEN 'weekly' THEN next_at + interval '1 week'
        WHEN 'monthly' THEN next_at + interval '1 month'
        WHEN 'yearly' THEN next_at + interval '1 year'
        ELSE NULL
      END;
    END LOOP;
    UPDATE public.reminders SET last_notified_at = now(), next_notification_at = next_at WHERE id = item.id;
    processed := processed + 1;
  END LOOP;
  RETURN processed;
END;
$$;

-- Finalize one owned schedule through the requested date, including its last day.
CREATE OR REPLACE FUNCTION public.finalize_pdf_payment_total(p_reminder_id uuid, p_end date)
RETURNS numeric LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE item public.reminders%ROWTYPE; payment_date date; end_date date; total numeric;
BEGIN
  SELECT * INTO item FROM public.reminders WHERE id = p_reminder_id AND user_id = auth.uid() AND closed_at IS NULL FOR UPDATE;
  IF NOT FOUND OR item.recurring_pdf IS NULL THEN RAISE EXCEPTION 'Payment reminder not found'; END IF;
  payment_date := NULLIF(item.recurring_pdf->>'payment_start_date', '')::date;
  end_date := LEAST(p_end, CURRENT_DATE, COALESCE(NULLIF(item.recurring_pdf->>'payment_end_date', '')::date, p_end));
  IF payment_date IS NULL OR end_date < payment_date THEN RAISE EXCEPTION 'Invalid payment period'; END IF;
  DELETE FROM public.recurring_pdf_payment_occurrences WHERE reminder_id = item.id AND scheduled_for > end_date;
  WHILE payment_date <= end_date LOOP
    INSERT INTO public.recurring_pdf_payment_occurrences (reminder_id, scheduled_for, amount, currency)
    VALUES (item.id, payment_date, (item.recurring_pdf->>'amount')::numeric, COALESCE(NULLIF(item.recurring_pdf->>'currency', ''), 'PLN'))
    ON CONFLICT (reminder_id, scheduled_for) DO NOTHING;
    payment_date := CASE COALESCE(item.recurring_pdf->>'payment_repeat', item.repeat)
      WHEN 'weekly' THEN payment_date + interval '1 week'
      WHEN 'monthly' THEN payment_date + interval '1 month'
      WHEN 'yearly' THEN payment_date + interval '1 year'
      ELSE NULL END;
    EXIT WHEN payment_date IS NULL;
  END LOOP;
  SELECT COALESCE(SUM(amount), 0) INTO total FROM public.recurring_pdf_payment_occurrences WHERE reminder_id = item.id;
  UPDATE public.pdf_archive_entries SET amount = total WHERE id = NULLIF(item.recurring_pdf->>'source_entry_id', '')::uuid AND user_id = item.user_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Source PDF entry not found'; END IF;
  RETURN total;
END; $$;
REVOKE ALL ON FUNCTION public.finalize_pdf_payment_total(uuid, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.finalize_pdf_payment_total(uuid, date) TO authenticated;
