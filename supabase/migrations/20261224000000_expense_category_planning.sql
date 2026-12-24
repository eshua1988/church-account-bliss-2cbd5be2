ALTER TABLE public.categories
  ADD COLUMN IF NOT EXISTS planning_year integer CHECK (planning_year BETWEEN 1900 AND 9999),
  ADD COLUMN IF NOT EXISTS planned_amount numeric CHECK (planned_amount >= 0);
