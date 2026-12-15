-- Raff multi-device / multi-user foundation for Supabase (PostgreSQL).
-- Apply only to a new backend project after reviewing the deployment checklist.
-- Never put a Supabase service-role key in the browser or in GitHub Pages.

create extension if not exists pgcrypto;

create table if not exists public.shops (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) between 2 and 160),
  owner_user_id uuid not null references auth.users(id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.shop_members (
  shop_id uuid not null references public.shops(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete restrict,
  display_name text not null,
  role text not null check (role in ('owner','accountant','cashier','sales_rep')),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  primary key (shop_id, user_id)
);

-- This bridge lets the current browser app migrate its existing records in small
-- steps. New accounting documents should move to typed relational tables later.
create table if not exists public.shop_records (
  shop_id uuid not null references public.shops(id) on delete cascade,
  entity_type text not null check (entity_type in (
    'profile','tax_config','product','customer','supplier','warehouse',
    'order','quote','business_doc','opening_balance','production_recipe','setting'
  )),
  record_id text not null,
  payload jsonb not null,
  created_by uuid not null references auth.users(id) on delete restrict,
  updated_by uuid not null references auth.users(id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  revision bigint not null default 1,
  primary key (shop_id, entity_type, record_id)
);

create index if not exists shop_records_shop_type_idx
  on public.shop_records (shop_id, entity_type, updated_at desc);

create table if not exists public.audit_events (
  id bigint generated always as identity primary key,
  shop_id uuid not null references public.shops(id) on delete cascade,
  entity_type text not null,
  record_id text not null,
  action text not null check (action in ('insert','update','delete')),
  actor_user_id uuid references auth.users(id) on delete set null,
  occurred_at timestamptz not null default now(),
  before_data jsonb,
  after_data jsonb
);

create index if not exists audit_events_shop_time_idx
  on public.audit_events (shop_id, occurred_at desc);

create or replace function public.current_shop_role(p_shop_id uuid)
returns text
language sql stable security definer
set search_path = ''
as $$
  select m.role
  from public.shop_members m
  where m.shop_id = p_shop_id
    and m.user_id = (select auth.uid())
    and m.active = true
  limit 1
$$;

create or replace function public.is_shop_member(p_shop_id uuid)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.shop_members m
    where m.shop_id = p_shop_id
      and m.user_id = (select auth.uid())
      and m.active = true
  )
$$;

create or replace function public.bootstrap_shop_owner()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
begin
  insert into public.shop_members (shop_id, user_id, display_name, role)
  values (new.id, new.owner_user_id, 'مالك المحل', 'owner');
  return new;
end
$$;

drop trigger if exists shops_add_owner on public.shops;
create trigger shops_add_owner
  after insert on public.shops
  for each row execute function public.bootstrap_shop_owner();

create or replace function public.record_shop_change()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
declare
  actor uuid := (select auth.uid());
begin
  if tg_op = 'INSERT' then
    new.created_by := actor;
    new.updated_by := actor;
    new.created_at := now();
    new.updated_at := now();
    new.revision := 1;
    insert into public.audit_events
      (shop_id, entity_type, record_id, action, actor_user_id, after_data)
    values
      (new.shop_id, new.entity_type, new.record_id, 'insert', actor, new.payload);
    return new;
  elsif tg_op = 'UPDATE' then
    new.created_by := old.created_by;
    new.created_at := old.created_at;
    new.updated_by := actor;
    new.updated_at := now();
    new.revision := old.revision + 1;
    insert into public.audit_events
      (shop_id, entity_type, record_id, action, actor_user_id, before_data, after_data)
    values
      (new.shop_id, new.entity_type, new.record_id, 'update', actor, old.payload, new.payload);
    return new;
  else
    insert into public.audit_events
      (shop_id, entity_type, record_id, action, actor_user_id, before_data)
    values
      (old.shop_id, old.entity_type, old.record_id, 'delete', actor, old.payload);
    return old;
  end if;
end
$$;

drop trigger if exists shop_records_audit on public.shop_records;
create trigger shop_records_audit
  before insert or update or delete on public.shop_records
  for each row execute function public.record_shop_change();

alter table public.shops enable row level security;
alter table public.shop_members enable row level security;
alter table public.shop_records enable row level security;
alter table public.audit_events enable row level security;

drop policy if exists shops_read_member on public.shops;
create policy shops_read_member on public.shops for select to authenticated
  using (public.is_shop_member(id));

drop policy if exists shops_create_self on public.shops;
create policy shops_create_self on public.shops for insert to authenticated
  with check (owner_user_id = (select auth.uid()));

drop policy if exists shops_update_owner on public.shops;
create policy shops_update_owner on public.shops for update to authenticated
  using (public.current_shop_role(id) = 'owner')
  with check (public.current_shop_role(id) = 'owner' and owner_user_id = (select auth.uid()));

drop policy if exists members_read_shop on public.shop_members;
create policy members_read_shop on public.shop_members for select to authenticated
  using (public.is_shop_member(shop_id));

-- Adding/removing staff must be performed by a trusted server-side invite flow;
-- there is deliberately no browser-side INSERT/DELETE policy for memberships.
drop policy if exists members_update_owner on public.shop_members;
create policy members_update_owner on public.shop_members for update to authenticated
  using (public.current_shop_role(shop_id) = 'owner')
  with check (public.current_shop_role(shop_id) = 'owner');

drop policy if exists records_read_shop on public.shop_records;
create policy records_read_shop on public.shop_records for select to authenticated
  using (
    public.current_shop_role(shop_id) in ('owner','accountant')
    or (public.current_shop_role(shop_id) = 'cashier' and entity_type in ('product','customer','order','business_doc'))
    or (public.current_shop_role(shop_id) = 'sales_rep' and entity_type in ('product','customer','order','quote') and (entity_type not in ('order','quote') or created_by = (select auth.uid())))
  );

drop policy if exists records_insert_roles on public.shop_records;
create policy records_insert_roles on public.shop_records for insert to authenticated
  with check (
    public.current_shop_role(shop_id) in ('owner','accountant')
    or (public.current_shop_role(shop_id) = 'cashier' and entity_type in ('product','customer','order','business_doc'))
    or (public.current_shop_role(shop_id) = 'sales_rep' and entity_type in ('customer','order','quote'))
  );

drop policy if exists records_update_roles on public.shop_records;
create policy records_update_roles on public.shop_records for update to authenticated
  using (
    public.current_shop_role(shop_id) in ('owner','accountant')
    or (public.current_shop_role(shop_id) = 'cashier' and entity_type in ('product','customer','order','business_doc'))
    or (public.current_shop_role(shop_id) = 'sales_rep' and entity_type in ('customer','order','quote') and created_by = (select auth.uid()))
  )
  with check (
    public.current_shop_role(shop_id) in ('owner','accountant')
    or (public.current_shop_role(shop_id) = 'cashier' and entity_type in ('product','customer','order','business_doc'))
    or (public.current_shop_role(shop_id) = 'sales_rep' and entity_type in ('customer','order','quote') and created_by = (select auth.uid()))
  );

drop policy if exists records_delete_owner on public.shop_records;
drop policy if exists records_delete_roles on public.shop_records;
create policy records_delete_roles on public.shop_records for delete to authenticated
  using (public.current_shop_role(shop_id) in ('owner','accountant'));

drop policy if exists audit_read_accounting on public.audit_events;
create policy audit_read_accounting on public.audit_events for select to authenticated
  using (public.current_shop_role(shop_id) in ('owner','accountant'));

-- Audit rows are append-only to application users. Writes are created by trigger.
revoke insert, update, delete, truncate on public.audit_events from anon, authenticated;

grant select, insert, update on public.shops to authenticated;
grant select, update on public.shop_members to authenticated;
grant select, insert, update, delete on public.shop_records to authenticated;
grant select on public.audit_events to authenticated;


