-- Years are calculated by PostgreSQL so the year selector never has to load
-- the whole transaction/PDF/notification archive into the browser.
create or replace function public.get_available_data_years()
returns table(year integer)
language sql
stable
security invoker
set search_path = public
as $$
  select distinct extract(year from source_date)::integer as year
  from (
    select date::date as source_date
    from public.transactions
    where user_id = auth.uid()

    union all

    select document_date::date as source_date
    from public.pdf_archive_entries
    where user_id = auth.uid()

    union all

    select created_at::date as source_date
    from public.notifications
    where user_id = auth.uid()
      and type <> 'push_subscription'
  ) dated_rows
  where source_date is not null
  order by year desc;
$$;

grant execute on function public.get_available_data_years() to authenticated;
