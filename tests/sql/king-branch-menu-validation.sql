-- All fixture writes are rolled back. Identity values may be consumed.
do $test$
declare
  fixture menu.menu_items%rowtype;
  split menu.menu_items%rowtype;
  changed menu.menu_items%rowtype;
  stale jsonb;
begin
  begin
    insert into menu.menu_items(branches,category,name_ko,image_url,price,is_available,sort_order)
      values ('both','_king_test','테스트','original',12,false,10) returning * into fixture;
    stale := jsonb_build_array(jsonb_build_object('id',fixture.id,'updated_at',fixture.updated_at,
      'fields',jsonb_build_object('image_url','new-photo')));
    perform public.king_save_branch_menu('uptown', stale);
    select * into strict split from menu.menu_items where category='_king_test' and branches='uptown';
    if split.price is distinct from 12 or split.image_url is distinct from 'new-photo' or split.is_available
       or not exists (select 1 from menu.menu_items where id=fixture.id and branches='downtown' and image_url='original') then
      raise exception 'incorrect split';
    end if;

    begin
      perform public.king_save_branch_menu('downtown', stale);
      raise exception 'stale update accepted';
    exception when raise_exception then
      if sqlerrm not like '메뉴가 변경%' then raise; end if;
    end;

    perform public.king_save_branch_menu('uptown', jsonb_build_array(jsonb_build_object(
      'id',split.id,'updated_at',split.updated_at,'fields',jsonb_build_object('sort_order',90,'description','new'))));
    select * into strict changed from menu.menu_items where id=split.id;
    if changed.sort_order is distinct from 90 or changed.description is distinct from 'new'
       or changed.image_url is distinct from 'new-photo' then raise exception 'incorrect edit'; end if;
    perform public.king_save_branch_menu('uptown', jsonb_build_array(jsonb_build_object(
      'id',changed.id,'updated_at',changed.updated_at,'remove',true)));
    if exists (select from menu.menu_items where id=split.id) or not exists (
      select from menu.menu_items where id=fixture.id and sort_order=10 and image_url='original'
    ) then raise exception 'incorrect removal'; end if;

    perform public.king_save_branch_menu('downtown','[{"fields":{"name_ko":"테스트","category":"_king_test_add","is_available":false}}]');
    if not exists (select from menu.menu_items where category='_king_test_add' and branches='downtown' and not is_available)
      then raise exception 'incorrect add'; end if;
    update menu.menu_items set branches='both' where id=fixture.id returning * into fixture;
    perform public.king_save_branch_menu('downtown', jsonb_build_array(jsonb_build_object(
      'id',fixture.id,'updated_at',fixture.updated_at,'remove',true)));
    if not exists (select from menu.menu_items where id=fixture.id and branches='uptown' and image_url='original')
      then raise exception 'incorrect shared removal'; end if;

    raise exception using errcode = 'K0001', message = 'rollback fixtures';
  exception when sqlstate 'K0001' then null;
  end;
end;
$test$;
select count(*) as total, count(*) filter (where category like '\_king\_test%') as fixtures from public.menu_items;
