-- Isolated fixtures, including a higher-priced flavor and a branch-specific split.
do $test$
declare
  first_item menu.menu_items%rowtype;
  second_item menu.menu_items%rowtype;
  split menu.menu_items%rowtype;
  grp jsonb := '{"id":"fixture","nameKo":"맛 테스트","nameEn":"Flavors","description":"","position":1}';
  normalized jsonb;
begin
  begin
    insert into menu.menu_items (branches,category,name_ko,price,flavor_group)
      values ('both','_qr_test','기본',12,grp) returning * into first_item;
    insert into menu.menu_items (branches,category,name_ko,price)
      values ('both','_qr_test','양념',15) returning * into second_item;
    perform public.king_save_branch_menu('downtown',jsonb_build_array(
      jsonb_build_object('id',second_item.id,'updated_at',second_item.updated_at,
        'fields',jsonb_build_object('flavor_group',grp || '{"position":2}'::jsonb))));
    select * into strict split from menu.menu_items where category='_qr_test' and branches='downtown';
    if split.flavor_group->>'position' is distinct from '2'
      or not exists (select from menu.menu_items where id = second_item.id and branches='uptown' and flavor_group is null)
      then raise exception 'incorrect group split'; end if;
    normalized := private.normalize_dining_order_items('downtown',jsonb_build_array(
      jsonb_build_object('menuId','menu-' || split.id,'quantity',2,'customizations','[]'::jsonb)));
    if (normalized->0->>'lineTotal')::numeric is distinct from 30 or normalized->0->>'nameKo' is distinct from '양념'
      then raise exception 'incorrect flavor order'; end if;
    perform public.king_save_branch_menu('downtown',jsonb_build_array(
      jsonb_build_object('id',split.id,'updated_at',split.updated_at,'fields','{"flavor_group":null}'::jsonb)));
    if not exists(select from menu.menu_items where id=split.id and price=15 and flavor_group is null)
      then raise exception 'incorrect removal'; end if;
    perform public.king_save_branch_menu('uptown',jsonb_build_array(
      jsonb_build_object('id',first_item.id,'updated_at',first_item.updated_at,'fields','{"image_url":"test"}'::jsonb)));
    if not exists(select from menu.menu_items where branches='uptown' and category='_qr_test' and flavor_group=grp)
      then raise exception 'group lost on photo edit'; end if;
    raise exception using errcode='K0001',message='rollback fixtures';
  exception when sqlstate 'K0001' then null;
  end;
end;
$test$;
select count(*) as menus, count(*) filter(where category='_qr_test') as fixtures from public.menu_items;
