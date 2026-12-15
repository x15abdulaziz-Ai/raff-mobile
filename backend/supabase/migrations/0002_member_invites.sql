-- Owner-managed staff accounts. Staff must first create their own Supabase login;
-- the owner can then attach that existing login to this shop with a limited role.
-- This avoids exposing a service-role key in the browser.

create or replace function public.owner_add_shop_member(
  p_shop_id uuid,
  p_email text,
  p_display_name text,
  p_role text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_user_id uuid;
begin
  if public.current_shop_role(p_shop_id) is distinct from 'owner' then
    raise exception 'OWNER_REQUIRED' using errcode = '42501';
  end if;

  if p_role not in ('accountant','cashier','sales_rep') then
    raise exception 'INVALID_ROLE' using errcode = '22023';
  end if;

  if coalesce(length(trim(p_display_name)), 0) < 2 then
    raise exception 'DISPLAY_NAME_REQUIRED' using errcode = '22023';
  end if;

  select u.id into target_user_id
  from auth.users u
  where lower(u.email) = lower(trim(p_email))
    and u.deleted_at is null
  limit 1;

  if target_user_id is null then
    raise exception 'USER_MUST_REGISTER_FIRST' using errcode = 'P0002';
  end if;

  if target_user_id = (select auth.uid()) then
    raise exception 'CANNOT_CHANGE_OWNER_MEMBERSHIP' using errcode = '22023';
  end if;

  insert into public.shop_members (shop_id, user_id, display_name, role, active)
  values (p_shop_id, target_user_id, trim(p_display_name), p_role, true)
  on conflict (shop_id, user_id) do update
    set display_name = excluded.display_name,
        role = excluded.role,
        active = true;

  return target_user_id;
end
$$;

revoke all on function public.owner_add_shop_member(uuid,text,text,text) from public, anon;
grant execute on function public.owner_add_shop_member(uuid,text,text,text) to authenticated;
