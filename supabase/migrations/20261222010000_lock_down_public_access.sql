-- Sicherheit: Der anon-Key ist Teil der ausgelieferten Web-App. Die App greift
-- ausschliesslich ueber ihre API (service_role) auf Tabellen und Funktionen zu,
-- daher brauchen anon und authenticated in public weder das eine noch das andere.

-- ------------------------------------------------------------
-- 1) product_categories
-- ------------------------------------------------------------
alter table public.product_categories enable row level security;
revoke all on table public.product_categories from public, anon, authenticated;

-- ------------------------------------------------------------
-- 2) Alle eigenen Funktionen: Ausfuehrung nur noch fuer service_role
--    (Funktionen von Extensions bleiben unveraendert.)
-- ------------------------------------------------------------
do $$
declare
  v_function regprocedure;
begin
  for v_function in
    select p.oid::regprocedure
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.prokind = 'f'
      and not exists (
        select 1
        from pg_depend d
        where d.classid = 'pg_proc'::regclass
          and d.objid = p.oid
          and d.deptype = 'e'
      )
  loop
    execute format('revoke all on function %s from public, anon, authenticated', v_function);
    execute format('grant execute on function %s to service_role', v_function);
  end loop;
end $$;

-- ------------------------------------------------------------
-- 3) Kuenftig angelegte Funktionen ebenfalls nicht automatisch freigeben
-- ------------------------------------------------------------
alter default privileges revoke execute on functions from public;
alter default privileges in schema public revoke execute on functions from anon, authenticated;
alter default privileges in schema public grant execute on functions to service_role;
