-- Only the existing branch-authorized manager review calls this private helper.
-- The closing sheet needs display names, never personnel or login details.
create or replace function private.queen_closing_review(b text, day_id bigint, day_date date) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  clear_floor boolean := true;
begin
  begin
    perform private.assert_dining_floor_closed(b);
  exception when raise_exception then
    if sqlerrm <> 'BUSINESS_DAY_TABLES_ACTIVE' then raise; end if;
    clear_floor := false;
  end;
  return jsonb_build_object(
    'report', private.queen_report_json(day_id),
    'servers', array(
      select distinct btrim(e.staff_key) as name
      from staff.employee_refs e
      where e.active and e.job_role = 'server' and e.branch_scope in (b, 'both')
        and char_length(btrim(e.staff_key)) between 1 and 80
      order by name
    ),
    'clear_floor', clear_floor,
    'tables', array(select table_code from public.dining_tables
      where branch = b and (current_party_id is not null or qr_number is not null) order by table_code),
    'sold_out', private.queen_opening_menu(b, day_date + 1),
    'voids', (select coalesce(jsonb_agg(jsonb_build_object(
      'at', a.created_at, 'table', r.table_code, 'quantity', -a.quantity_delta,
      'name_ko', i.name_ko, 'name_en', i.name_en,
      'reason', coalesce(nullif(a.request_payload->>'reason',''), a.reason)
    ) order by a.created_at desc, a.id desc), '[]'::jsonb)
    from public.dining_order_item_adjustments a
    left join public.dining_order_items i on i.id = a.order_item_id
    left join public.dining_requests r on r.id = a.request_id and r.branch = b
    where a.business_day_id = day_id and a.branch = b and a.request_payload->>'action' = 'void')
  );
end;
$$;
revoke all on function private.queen_closing_review(text,bigint,date) from public, anon, authenticated, service_role;
