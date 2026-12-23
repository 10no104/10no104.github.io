-- The caller's existing view permissions and RLS still apply. Compare the
-- actual ordered values, so a deletion, branch split or sell-out invalidates
-- a cached menu even when another item's updated_at is more recent.
create function public.get_public_menu_if_changed(
  p_branch text, p_known_revision text default null
) returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare
  b text := lower(btrim(p_branch));
  items jsonb;
  revision text;
begin
  if b is null or b not in ('downtown', 'uptown') then
    raise exception 'INVALID_BRANCH' using errcode = '22023';
  end if;
  select coalesce(jsonb_agg(m order by m.sort_order nulls last, m.id), '[]'::jsonb)
    into items
  from (
    select id, sort_order, all_sort_order, category, label, name_ko, name_en,
           description, price, image_url, tags, ingredient, flavor_group
    from public.menu_items
    where is_available and branches in ('both', b)
  ) m;
  revision := encode(sha256(convert_to(b || items::text, 'UTF8')), 'hex');
  if p_known_revision = revision then
    return jsonb_build_object('branch', b, 'revision', revision, 'unchanged', true);
  end if;
  return jsonb_build_object('branch', b, 'revision', revision, 'unchanged', false, 'items', items);
end;
$$;

-- Staff use their own search fields and order. This invokes the original
-- staff-only function (including branch authorization) on every check.
create function public.get_dining_staff_menu_if_changed(
  p_branch text, p_known_revision text default null
) returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare
  b text := lower(btrim(p_branch));
  items jsonb;
  revision text;
begin
  if b is null or b not in ('downtown', 'uptown') then
    raise exception 'INVALID_BRANCH' using errcode = '22023';
  end if;
  items := public.get_dining_staff_menu(b);
  revision := encode(sha256(convert_to(b || items::text, 'UTF8')), 'hex');
  if p_known_revision = revision then
    return jsonb_build_object('branch', b, 'revision', revision, 'unchanged', true);
  end if;
  return jsonb_build_object('branch', b, 'revision', revision, 'unchanged', false, 'items', items);
end;
$$;

revoke all on function public.get_public_menu_if_changed(text,text),
  public.get_dining_staff_menu_if_changed(text,text) from public, anon, authenticated, service_role;
grant execute on function public.get_public_menu_if_changed(text,text) to anon, authenticated;
grant execute on function public.get_dining_staff_menu_if_changed(text,text) to authenticated;
notify pgrst, 'reload schema';
