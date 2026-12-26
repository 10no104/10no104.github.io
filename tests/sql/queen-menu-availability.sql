-- Run as owner in a test DB. Use a shared menu item and roll back every flag.
begin;
set local role authenticated;
do $$
begin
  begin
    perform public.set_queen_menu_sold_out('uptown',1,true,current_date);
    raise exception 'Allowed a menu edit without a staff PIN';
  exception when insufficient_privilege then null; end;
  begin
    perform public.open_dining_business_day('uptown',current_date,'[]','{"1":true}');
    raise exception 'Allowed a menu review without a manager PIN';
  exception when insufficient_privilege then null; end;
end $$;
reset role;

do $$
declare
  item_id bigint;
  today date := private.downtown_business_date(clock_timestamp());
  dt text;
  up text;
  changed jsonb;
begin
  select id into strict item_id from menu.menu_items
    where branches='both' and is_available order by id limit 1;
  delete from menu.queen_sold_out where menu_id=item_id;
  dt := public.get_public_menu_if_changed('downtown')->>'revision';
  up := public.get_public_menu_if_changed('uptown')->>'revision';
  insert into menu.queen_sold_out(branch,menu_id,business_date)
    values ('downtown',item_id,today-3),('uptown',item_id,today);
  if not (private.queen_opening_menu('downtown',today) @> jsonb_build_array(jsonb_build_object('id',item_id)))
    or private.queen_opening_menu('uptown',today) @> jsonb_build_array(jsonb_build_object('id',item_id))
    then raise exception 'Skipped days or pre-opening flags reviewed incorrectly'; end if;

  delete from menu.queen_sold_out where branch='uptown' and menu_id=item_id;
  set local role anon;
  changed := public.get_public_menu_if_changed('downtown',dt);
  if not (changed->'items' @> jsonb_build_array(jsonb_build_object('id',item_id,'sold_out',true)))
    or changed->>'unchanged' is distinct from 'false'
    or public.get_public_menu_if_changed('uptown',up)->>'unchanged' is distinct from 'true'
    then raise exception 'Incorrect sold-out badge or menu revision'; end if;
  begin
    perform business_date from menu.queen_sold_out;
    raise exception 'Exposed internal date';
  exception when insufficient_privilege then null; end;
  begin
    delete from menu.queen_sold_out where menu_id=item_id;
    raise exception 'Allowed direct menu flag changes';
  exception when insufficient_privilege then null; end;
  reset role;
  delete from menu.queen_sold_out where branch='downtown' and menu_id=item_id;
  if public.get_public_menu_if_changed('downtown',dt)->>'unchanged' is distinct from 'true'
    then raise exception 'Removing the flag did not restore the original menu'; end if;
end $$;
rollback;
