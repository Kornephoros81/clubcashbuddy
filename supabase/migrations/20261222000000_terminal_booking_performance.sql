-- Performance: Buchungen sollen den Terminal-Katalog nicht mehr invalidieren,
-- und die Geraetepruefung braucht nur noch einen Datenbank-Aufruf.

-- updated_at bestimmt die Katalog-Version (get_terminal_catalog_versions) und darf
-- sich daher nur bei terminalrelevanten Aenderungen bewegen, nicht bei Guthaben
-- oder Lagerbestand.
drop trigger if exists tg_members_updated_at on public.members;
create trigger tg_members_updated_at
before update on public.members
for each row
when (
  row(old.firstname, old.lastname, old.active, old.is_guest, old.settled, old.cost_price_only, old.archived_at)
  is distinct from
  row(new.firstname, new.lastname, new.active, new.is_guest, new.settled, new.cost_price_only, new.archived_at)
)
execute function public.trg_set_updated_at();

drop trigger if exists tg_products_updated_at on public.products;
create trigger tg_products_updated_at
before update on public.products
for each row
when (
  row(old.name, old.price, old.guest_price, old.category, old.active, old.inventoried,
      old.revenue_neutral, old.mhd_sale_enabled, old.package_size, old.last_purchase_price_cents,
      old.product_image_path, old.product_image_version, old.product_image_data_url)
  is distinct from
  row(new.name, new.price, new.guest_price, new.category, new.active, new.inventoried,
      new.revenue_neutral, new.mhd_sale_enabled, new.package_size, new.last_purchase_price_cents,
      new.product_image_path, new.product_image_version, new.product_image_data_url)
)
execute function public.trg_set_updated_at();

-- Session anwenden und aktives Geraet pruefen in einem Aufruf.
-- Liefert keine Zeile, wenn die Session nicht zu einem aktiven Geraet gehoert.
create or replace function public.app_verify_device_session(p_token text)
returns table(device_id uuid)
language sql
security definer
set search_path = public, extensions, pg_temp
as $function$
  select d.id
  from public.app_apply_session(p_token) s
  join public.kiosk_devices d on d.id = s.actor_id
  where s.role = 'device'
    and s.actor_type = 'device'
    and d.active = true;
$function$;

revoke all on function public.app_verify_device_session(text) from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on function public.app_verify_device_session(text) from anon';
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on function public.app_verify_device_session(text) from authenticated';
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant execute on function public.app_verify_device_session(text) to service_role';
  end if;
end $$;
