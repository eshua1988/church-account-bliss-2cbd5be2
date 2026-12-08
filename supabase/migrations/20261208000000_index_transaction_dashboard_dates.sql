-- The dashboard filters by account and transaction date, then sorts by date.
-- This index prevents a full history scan when a year is selected.
create index if not exists transactions_user_date_created_at_idx
  on public.transactions (user_id, date desc, created_at desc);
