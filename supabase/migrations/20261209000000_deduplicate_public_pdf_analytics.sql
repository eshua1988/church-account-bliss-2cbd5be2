-- Match PDF statistics: collapse copies recreated from the same PDF while
-- retaining separate documents, currencies and unlinked archive entries.
CREATE OR REPLACE FUNCTION public.public_analytics_summary(
  target_user_id uuid, from_date date, to_date date, analytics_source text DEFAULT 'all'
)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  WITH pdf_candidates AS MATERIALIZED (
    SELECT p.*, EXISTS (
      SELECT 1 FROM public.reminders r
      WHERE r.user_id = p.user_id AND r.recurring_pdf->>'source_entry_id' = p.id::text
    ) AS preferred
    FROM public.pdf_archive_entries p
    WHERE analytics_source IN ('pdf', 'all') AND p.user_id = target_user_id
      AND p.document_date >= from_date AND (to_date IS NULL OR p.document_date <= to_date)
  ), pdf_ranked AS (
    SELECT p.*,
      count(*) OVER source_group AS source_count,
      bool_or(preferred) OVER source_group AS source_preferred,
      row_number() OVER (PARTITION BY source_pdf_path, type, document_date, amount,
        upper(trim(coalesce(currency, ''))), coalesce(department_name, ''), coalesce(basis, ''),
        coalesce(issued_to, ''), source_notification_id ORDER BY preferred DESC, id) AS source_row
    FROM pdf_candidates p
    WHERE p.source_pdf_path IS NOT NULL AND p.source_pdf_path <> '' AND p.source_notification_id IS NOT NULL
    WINDOW source_group AS (PARTITION BY source_pdf_path, type, document_date, amount,
      upper(trim(coalesce(currency, ''))), coalesce(department_name, ''), coalesce(basis, ''),
      coalesce(issued_to, ''), source_notification_id)
  ), pdf_selected AS (
    SELECT p.*,
      min(source_count) OVER receipt_group AS min_count,
      dense_rank() OVER (PARTITION BY source_pdf_path, type, document_date, amount,
        upper(trim(coalesce(currency, ''))), coalesce(department_name, ''), coalesce(basis, ''),
        coalesce(issued_to, '') ORDER BY source_preferred DESC, source_count, source_notification_id) AS source_rank
    FROM pdf_ranked p
    WINDOW receipt_group AS (PARTITION BY source_pdf_path, type, document_date, amount,
      upper(trim(coalesce(currency, ''))), coalesce(department_name, ''), coalesce(basis, ''), coalesce(issued_to, ''))
  ), filtered AS MATERIALIZED (
    SELECT t.date, t.type, t.currency, t.amount,
      COALESCE(t.department_name, 'Без отдела') AS department_name,
      COALESCE(c.name, 'Без категории') AS category_name
    FROM public.transactions t LEFT JOIN public.categories c ON c.id = t.category_id
    WHERE analytics_source IN ('bank', 'all') AND t.user_id = target_user_id
      AND t.date >= from_date AND (to_date IS NULL OR t.date <= to_date)
    UNION ALL
    SELECT p.document_date, p.type, p.currency, p.amount,
      COALESCE(p.department_name, 'Без отдела'), COALESCE(c.name, 'Без категории')
    FROM pdf_selected p LEFT JOIN public.categories c ON c.id::text = p.category_id
    WHERE p.source_rank = 1 AND p.source_row <= p.min_count
    UNION ALL
    SELECT p.document_date, p.type, p.currency, p.amount,
      COALESCE(p.department_name, 'Без отдела'), COALESCE(c.name, 'Без категории')
    FROM pdf_candidates p LEFT JOIN public.categories c ON c.id::text = p.category_id
    WHERE p.source_pdf_path IS NULL OR p.source_pdf_path = '' OR p.source_notification_id IS NULL
  ),
  currency_totals AS (SELECT type, currency, SUM(amount) amount, COUNT(*) transaction_count FROM filtered GROUP BY type, currency),
  department_totals AS (SELECT department_name, currency, COALESCE(SUM(amount) FILTER (WHERE type = 'income'), 0) income, COALESCE(SUM(amount) FILTER (WHERE type = 'expense'), 0) expense FROM filtered GROUP BY department_name, currency),
  category_totals AS (SELECT category_name, currency, COALESCE(SUM(amount) FILTER (WHERE type = 'income'), 0) income, COALESCE(SUM(amount) FILTER (WHERE type = 'expense'), 0) expense, COUNT(*) FILTER (WHERE type = 'income') income_count, COUNT(*) FILTER (WHERE type = 'expense') expense_count FROM filtered GROUP BY category_name, currency),
  daily_totals AS (SELECT date, currency, COALESCE(SUM(amount) FILTER (WHERE type = 'income'), 0) income, COALESCE(SUM(amount) FILTER (WHERE type = 'expense'), 0) expense, COUNT(*) FILTER (WHERE type = 'income') income_count, COUNT(*) FILTER (WHERE type = 'expense') expense_count FROM filtered GROUP BY date, currency ORDER BY date),
  source_totals AS (SELECT COUNT(*) FILTER (WHERE type = 'income') income, COUNT(*) FILTER (WHERE type = 'expense') expense FROM filtered)
  SELECT jsonb_build_object(
    'currencyTotals', COALESCE((SELECT jsonb_agg(to_jsonb(currency_totals)) FROM currency_totals), '[]'::jsonb),
    'departmentTotals', COALESCE((SELECT jsonb_agg(to_jsonb(department_totals)) FROM department_totals), '[]'::jsonb),
    'categoryTotals', COALESCE((SELECT jsonb_agg(to_jsonb(category_totals)) FROM category_totals), '[]'::jsonb),
    'dailyTotals', COALESCE((SELECT jsonb_agg(to_jsonb(daily_totals)) FROM daily_totals), '[]'::jsonb),
    'notificationTotals', COALESCE((SELECT to_jsonb(source_totals) FROM source_totals), '{"income":0,"expense":0}'::jsonb)
  );
$$;
REVOKE ALL ON FUNCTION public.public_analytics_summary(uuid, date, date, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.public_analytics_summary(uuid, date, date, text) TO service_role;
