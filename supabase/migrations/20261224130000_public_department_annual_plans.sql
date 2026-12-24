-- Annual budgets use full-year expenses for the selected source, even when the
-- analytics date filter shows a shorter period. Plans currently have no
-- currency field and are explicitly denominated in PLN.
CREATE OR REPLACE FUNCTION public.public_department_annual_plans(
  target_user_id uuid, from_date date, to_date date, analytics_source text DEFAULT 'all'
) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  WITH plans AS MATERIALIZED (
    SELECT name, planning_year AS year, planned_amount
    FROM public.categories
    WHERE user_id = target_user_id AND type = 'expense'
      AND planning_year IS NOT NULL AND planned_amount IS NOT NULL
      AND planning_year >= extract(year FROM from_date)::integer
      AND (to_date IS NULL OR planning_year <= extract(year FROM to_date)::integer)
  ), year_summaries AS MATERIALIZED (
    SELECT year, public.public_analytics_summary(
      target_user_id, make_date(year, 1, 1), make_date(year, 12, 31), analytics_source
    ) AS summary FROM (SELECT DISTINCT year FROM plans) years
  ), results AS (
    SELECT p.name AS department_name, p.year, p.planned_amount, 'PLN'::text AS currency,
      coalesce(sum((item->>'expense')::numeric) FILTER (
        WHERE item->>'currency' = 'PLN'
          AND lower(regexp_replace(trim(item->>'department_name'), '\s+', ' ', 'g')) = lower(regexp_replace(trim(p.name), '\s+', ' ', 'g'))
      ), 0) AS annual_expense
    FROM plans p JOIN year_summaries y ON y.year = p.year
    LEFT JOIN LATERAL jsonb_array_elements(y.summary->'departmentTotals') item ON true
    GROUP BY p.name, p.year, p.planned_amount
  )
  SELECT coalesce(jsonb_agg(to_jsonb(results) ORDER BY year DESC, department_name), '[]'::jsonb) FROM results;
$$;
REVOKE ALL ON FUNCTION public.public_department_annual_plans(uuid, date, date, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.public_department_annual_plans(uuid, date, date, text) TO service_role;
