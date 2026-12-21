-- Each CMS instance reads the current revision and sends only changed records.
-- The table and the stored document keep their existing format.
create function public.save_cms_changes_v1(expected_at timestamptz, changes jsonb)
returns timestamptz
language plpgsql security invoker
set search_path = ''
set statement_timeout = '45s'
as $fn$
declare
  original jsonb;
  previous_rows jsonb;
  rebuilt jsonb;
  part record;
  stamp timestamptz;
begin
  if expected_at is null or jsonb_typeof(changes) is distinct from 'object'
     or jsonb_typeof(changes->'fields') is distinct from 'object'
     or jsonb_typeof(changes->'lists') is distinct from 'object' then
    raise exception 'Invalid CMS changes';
  end if;
  select s.data into original from public.cms_store as s
    where s.id=1 and s.updated_at=expected_at for update;
  if not found then return null; end if;
  if jsonb_typeof(original->'reports') is distinct from 'array' then
    raise exception 'CMS data unavailable';
  end if;
  -- Each array element either refers to an unchanged zero-based index or
  -- contains a new object. This preserves insertions, deletions and order.
  for part in select key,value from jsonb_each(changes->'lists') loop
    previous_rows := original->part.key;
    if jsonb_typeof(previous_rows) is distinct from 'array' or
       jsonb_typeof(part.value) is distinct from 'array' then
      raise exception 'Unexpected CMS list';
    end if;
    select coalesce(jsonb_agg(
        case jsonb_typeof(e.item)
          when 'number' then previous_rows->(e.item::text::integer)
          when 'object' then e.item
        end order by e.n), '[]'::jsonb)
      into rebuilt from jsonb_array_elements(part.value) with ordinality as e(item,n);
    if rebuilt @> '[null]'::jsonb then raise exception 'Invalid CMS index'; end if;
    original := jsonb_set(original,array[part.key],rebuilt,false);
  end loop;
  original := original || (changes->'fields');
  if jsonb_typeof(original->'reports') is distinct from 'array' or
     jsonb_typeof(original->'clients') is distinct from 'array' or
     jsonb_typeof(original->'periods') is distinct from 'array' then
    raise exception 'Invalid CMS document';
  end if;
  stamp := greatest(clock_timestamp(),expected_at + interval '1 microsecond');
  update public.cms_store set data=original,updated_at=stamp where id=1;
  if not found then raise exception 'CMS update failed'; end if;
  return stamp;
end
$fn$;
revoke all on function public.save_cms_changes_v1(timestamptz,jsonb) from public, anon, authenticated;
grant execute on function public.save_cms_changes_v1(timestamptz,jsonb) to service_role;
notify pgrst, 'reload schema';
