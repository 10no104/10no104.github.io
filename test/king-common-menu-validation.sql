-- All fixture writes are rolled back. Identity values may be consumed.
do $test$
declare
  down_item menu.menu_items%rowtype;
  up_item menu.menu_items%rowtype;
  unique_item menu.menu_items%rowtype;
  shared_item menu.menu_items%rowtype;
  down_edit jsonb;
  up_edit jsonb;
  rejected jsonb;
begin
  begin
    insert into menu.menu_items(branches,category,name_ko,price,is_available)
      values ('downtown','_king_common_test','_king_common_test_downtown',12,false) returning * into down_item;
    insert into menu.menu_items(branches,category,name_ko,price,is_available)
      values ('uptown','_king_common_test','_king_common_test_uptown',17,false) returning * into up_item;
    insert into menu.menu_items(branches,category,name_ko,price,is_available)
      values ('downtown','_king_common_test','_king_common_test_unique',21,false) returning * into unique_item;

    down_edit := jsonb_build_object('id',down_item.id,'updated_at',down_item.updated_at,
      'branches',down_item.branches,'fields','{"description":"common edit"}'::jsonb);
    up_edit := jsonb_build_object('id',up_item.id,'updated_at',up_item.updated_at,
      'branches',up_item.branches,'fields','{"description":"common edit"}'::jsonb);

    -- The lower ID is a valid change. A conflict on the next row must undo it.
    foreach rejected in array array[
      up_edit - 'branches',
      up_edit || '{"branches":"invalid"}'::jsonb,
      up_edit || '{"branches":"both"}'::jsonb,
      up_edit || jsonb_build_object('updated_at',up_item.updated_at - interval '1 day')
    ] loop
      begin
        perform public.king_save_branch_menu('both',jsonb_build_array(down_edit,rejected));
        raise exception 'invalid common edit accepted: %', rejected;
      exception when raise_exception then
        if sqlerrm not like '메뉴가 변경%' then raise; end if;
      end;
      if not exists (select from menu.menu_items m where m.id=down_item.id and to_jsonb(m)=to_jsonb(down_item))
        or not exists (select from menu.menu_items m where m.id=up_item.id and to_jsonb(m)=to_jsonb(up_item))
        then raise exception 'partial common edit after conflict'; end if;
    end loop;

    perform public.king_save_branch_menu('both',jsonb_build_array(down_edit,up_edit));
    select * into strict down_item from menu.menu_items
      where id=down_item.id and branches='downtown' and price=12 and description='common edit';
    select * into strict up_item from menu.menu_items
      where id=up_item.id and branches='uptown' and price=17 and description='common edit';
    if (select count(*) from menu.menu_items where category='_king_common_test') <> 3
      or not exists (select from menu.menu_items m where m.id=unique_item.id and to_jsonb(m)=to_jsonb(unique_item))
      then raise exception 'paired edit split a row or changed the unique menu'; end if;

    perform public.king_save_branch_menu('both',jsonb_build_array(jsonb_build_object('fields',
      '{"category":"_king_common_test","name_ko":"_king_common_test_both","price":15,"is_available":false}'::jsonb)));
    select * into strict shared_item from menu.menu_items where category='_king_common_test'
      and name_ko='_king_common_test_both' and branches='both' and price=15 and not is_available;
    perform public.king_save_branch_menu('both',jsonb_build_array(jsonb_build_object(
      'id',shared_item.id,'updated_at',shared_item.updated_at,'branches',shared_item.branches,
      'fields','{"description":"shared edit"}'::jsonb)));
    if (select count(*) from menu.menu_items where category='_king_common_test') <> 4
      or not exists (select from menu.menu_items where id=shared_item.id and branches='both'
        and description='shared edit' and price=15)
      then raise exception 'shared edit did not update the original row in place'; end if;

    perform public.king_save_branch_menu('both',jsonb_build_array(
      jsonb_build_object('id',down_item.id,'updated_at',down_item.updated_at,'branches',down_item.branches,'remove',true),
      jsonb_build_object('id',up_item.id,'updated_at',up_item.updated_at,'branches',up_item.branches,'remove',true)));
    if exists (select from menu.menu_items where id in (down_item.id,up_item.id))
      or not exists (select from menu.menu_items m where m.id=unique_item.id and to_jsonb(m)=to_jsonb(unique_item))
      or not exists (select from menu.menu_items where id=shared_item.id and branches='both')
      then raise exception 'incorrect paired removal'; end if;

    raise exception using errcode='K0001', message='rollback fixtures';
  exception when sqlstate 'K0001' then null;
  end;
end;
$test$;
select count(*) as total, count(*) filter (where category='_king_common_test') as fixtures from public.menu_items;
