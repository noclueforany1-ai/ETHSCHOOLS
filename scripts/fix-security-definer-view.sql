-- Fixes the Supabase Security Advisor "Security Definer View" (CRITICAL)
-- warning on public.school_city_counts.
--
-- By default a Postgres view runs with the permissions of the user who
-- CREATED it (usually the all-powerful "postgres" role), so it ignores the
-- Row Level Security rules of the tables it reads. security_invoker makes it
-- run with the permissions of whoever is QUERYING it (the website's public
-- key), so table security rules apply normally.
--
-- Safe for the site: the schools table already allows public reads, so the
-- location filter on /schools keeps working.
--
-- Run in: Supabase dashboard > SQL Editor > New query > paste > Run.

ALTER VIEW public.school_city_counts SET (security_invoker = true);

-- Check (should return 1 row with security_invoker=true):
SELECT relname, reloptions FROM pg_class WHERE relname = 'school_city_counts';
