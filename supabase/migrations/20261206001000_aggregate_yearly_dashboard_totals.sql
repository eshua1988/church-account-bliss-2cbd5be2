-- Keep yearly dashboard totals in PostgreSQL. Returning every transaction to
-- the Edge Function caused request timeouts for large archives.
create or replace function public.get_transaction_currency_totals_for_years(
  p_user_id uuid,
  p_years integer[]
)
returns table(
  currency text,
  income numeric,
  expense numeric,
  transaction_count bigint
)
language sql
stable
security definer
set search_path = public
as $$
  select
    t.currency,
    coalesce(sum(t.amount) filter (where t.type = 'income'), 0) as income,
    coalesce(sum(t.amount) filter (where t.type = 'expense'), 0) as expense,
    count(*) as transaction_count
  from public.transactions t
  where t.user_id = p_user_id
    and extract(year from t.date)::integer = any(p_years)
  group by t.currency;
$$;

revoke all on function public.get_transaction_currency_totals_for_years(uuid, integer[]) from public, anon, authenticated;
grant execute on function public.get_transaction_currency_totals_for_years(uuid, integer[]) to service_role;
