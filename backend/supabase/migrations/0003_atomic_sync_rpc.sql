-- Atomic, revision-checked batch writes for browser clients.
-- A stale device gets a conflict instead of silently overwriting newer data.

create or replace function public.apply_shop_record_changes(
  p_shop_id uuid,
  p_changes jsonb
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  change jsonb;
  existing_revision bigint;
  op text;
  etype text;
  rid text;
  expected_revision bigint;
  changed_count integer := 0;
begin
  if not public.is_shop_member(p_shop_id) then
    raise exception 'SHOP_MEMBERSHIP_REQUIRED' using errcode = '42501';
  end if;
  if p_changes is null or jsonb_typeof(p_changes) is distinct from 'array' then
    raise exception 'CHANGES_MUST_BE_ARRAY' using errcode = '22023';
  end if;
  if jsonb_array_length(p_changes) > 500 then
    raise exception 'BATCH_TOO_LARGE' using errcode = '22023';
  end if;

  for change in select value from jsonb_array_elements(p_changes)
  loop
    op := change->>'op';
    etype := change->>'entity_type';
    rid := change->>'record_id';
    expected_revision := nullif(change->>'expected_revision', '')::bigint;

    if op is null or op not in ('upsert','delete') or etype is null or rid is null then
      raise exception 'INVALID_CHANGE' using errcode = '22023';
    end if;

    select r.revision into existing_revision
    from public.shop_records r
    where r.shop_id = p_shop_id and r.entity_type = etype and r.record_id = rid
    for update;

    if expected_revision is null then
      if existing_revision is not null then
        raise exception 'SYNC_CONFLICT:%:%', etype, rid using errcode = '40001';
      end if;
    elsif existing_revision is distinct from expected_revision then
      raise exception 'SYNC_CONFLICT:%:%', etype, rid using errcode = '40001';
    end if;

    if op = 'delete' then
      if expected_revision is null then
        raise exception 'SYNC_CONFLICT:%:%', etype, rid using errcode = '40001';
      end if;
      delete from public.shop_records
      where shop_id = p_shop_id and entity_type = etype and record_id = rid
        and revision = expected_revision;
      if not found then
        raise exception 'SYNC_CONFLICT:%:%', etype, rid using errcode = '40001';
      end if;
    else
      if change->'payload' is null or jsonb_typeof(change->'payload') is distinct from 'object' then
        raise exception 'PAYLOAD_MUST_BE_OBJECT' using errcode = '22023';
      end if;
      if expected_revision is null then
        insert into public.shop_records
          (shop_id, entity_type, record_id, payload, created_by, updated_by)
        values (p_shop_id, etype, rid, change->'payload', auth.uid(), auth.uid());
      else
        update public.shop_records
        set payload = change->'payload'
        where shop_id = p_shop_id and entity_type = etype and record_id = rid
          and revision = expected_revision;
        if not found then
          raise exception 'SYNC_CONFLICT:%:%', etype, rid using errcode = '40001';
        end if;
      end if;
    end if;
    changed_count := changed_count + 1;
  end loop;

  return jsonb_build_object('changed', changed_count);
end
$$;

revoke all on function public.apply_shop_record_changes(uuid,jsonb) from public, anon;
grant execute on function public.apply_shop_record_changes(uuid,jsonb) to authenticated;

-- Enable near-real-time notifications for connected devices in Supabase.
do $body$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
       where pubname = 'supabase_realtime'
         and schemaname = 'public' and tablename = 'shop_records'
     ) then
    alter publication supabase_realtime add table public.shop_records;
  end if;
end
$body$;


