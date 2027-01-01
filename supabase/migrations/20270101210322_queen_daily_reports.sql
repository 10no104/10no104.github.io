-- Each ledger owns one editable report. Only an explicit final save seals it.
-- Carrying yesterday's unfinished day over never fabricates staff times.
set local lock_timeout = '5s';

create table private.queen_day_reports (
  business_day_id bigint primary key references public.dining_business_days(id),
  revision integer not null check (revision > 0),
  needs text not null check (char_length(needs) <= 4000),
  notes text not null check (char_length(notes) <= 4000),
  shifts jsonb not null check (jsonb_typeof(shifts) = 'array'),
  closed_at timestamptz,   -- operator's local time converted in Toronto
  recorded_at timestamptz, -- database time of finalization only
  updated_at timestamptz not null,
  updated_by uuid not null
);
alter table private.queen_day_reports enable row level security;
revoke all on private.queen_day_reports from public, anon, authenticated, service_role;

create function private.queen_report_json(p_day bigint) returns jsonb
language sql stable set search_path = '' as $$
  select to_jsonb(r) - 'updated_by' from private.queen_day_reports r where r.business_day_id = p_day;
$$;

-- Omit financial fields even for voids. A review must also detect live QR
-- links or seats left over from another device, even when the map looks empty.
create function private.queen_closing_review(b text, day_id bigint, day_date date) returns jsonb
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

create or replace function private.read_queen_business_day(p_branch text, p_review boolean)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  b text := lower(trim(p_branch));
  result jsonb;
  opening boolean;
  manager boolean;
  target_date date;
  day_id bigint;
begin
  perform private.assert_dining_admin(b, array['admin','manager','floor','cashier']);
  if b is null or b not in ('downtown','uptown') then raise exception 'Invalid branch'; end if;
  manager := private.can_use_dining_staff_session(b,array['admin','manager']);
  result := private.queen_business_day(b,false) - 'total' - 'paid';
  target_date := (result->>'target_date')::date;
  day_id := (result->>'id')::bigint;
  opening := (result->>'can_open')::boolean or (
    result->>'status' = 'OPEN' and (result->>'business_date')::date < target_date
  );
  if p_review and opening then
    result := result || jsonb_build_object(
      'previous_days', private.queen_opening_days(b),
      'sold_out', private.queen_opening_menu(b, target_date)
    );
  elsif p_review and manager and (result->>'can_seat')::boolean then
    result := result || jsonb_build_object(
      'close_review', private.queen_closing_review(b,day_id,target_date)
    );
  end if;
  if manager and p_review then
    -- Only hand off notes from the immediately preceding service. Never
    -- include a previous server's shift details on the opening screen.
    result := result || jsonb_build_object('handover', (
      select jsonb_build_object('business_date', d.business_date, 'needs', r.needs, 'notes', r.notes)
      from public.dining_business_days d
      left join private.queen_day_reports r on r.business_day_id = d.id
      where d.branch = b and d.business_date < target_date
      order by d.business_date desc, d.id desc limit 1
    ));
  end if;
  return result || jsonb_build_object(
    'can_open', opening, 'can_manage', manager,
    'has_draft', manager and exists (select 1 from private.queen_day_reports
      where business_day_id = day_id and recorded_at is null)
  );
end;
$$;

-- Operate on Toronto wall times, even if the tablet uses a different zone.
create function private.queen_shift_time(p_date date, p_clock text)
returns timestamptz language plpgsql stable set search_path = '' as $$
declare
  wall timestamp;
  instant timestamptz;
begin
  if nullif(p_clock,'') is null then return null; end if;
  if p_clock !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then raise exception 'INVALID_SHIFT_TIME'; end if;
  wall := p_date + p_clock::time;
  if p_clock::time < time '06:00' then wall := wall + interval '1 day'; end if;
  instant := wall at time zone 'America/Toronto';
  if instant at time zone 'America/Toronto' <> wall then raise exception 'INVALID_SHIFT_TIME'; end if;
  return instant;
end;
$$;

create function private.save_queen_closing(
  p_branch text, p_business_day_id bigint, p_revision integer, p_report jsonb, p_finalize boolean
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  b text := lower(trim(p_branch));
  d public.dining_business_days;
  previous private.queen_day_reports;
  shift jsonb;
  server_name text;
  started timestamptz;
  ended timestamptz;
  entries jsonb := '[]';
  closing_time timestamptz;
  sealed timestamptz;
begin
  perform private.assert_dining_admin(b,array['admin','manager']);
  if b is null or b not in ('downtown','uptown') then raise exception 'Invalid branch'; end if;
  if p_finalize is null or jsonb_typeof(p_report) is distinct from 'object'
    or jsonb_typeof(p_report->'needs') is distinct from 'string'
    or jsonb_typeof(p_report->'notes') is distinct from 'string'
    or jsonb_typeof(p_report->'shifts') is distinct from 'array'
    or char_length(p_report->>'notes') > 4000 or char_length(p_report->>'needs') > 4000
  then raise exception 'INVALID_DAY_REPORT'; end if;
  if jsonb_array_length(p_report->'shifts') > 50 then raise exception 'INVALID_DAY_REPORT'; end if;

  -- Same lock ordering as opening and seating. A stale draft must neither
  -- overwrite another device's edits nor finalize a different business day.
  perform pg_advisory_xact_lock(hashtext('party-qr:' || b));
  perform pg_advisory_xact_lock(hashtext('dining-business-day:' || b));
  if p_finalize then perform private.assert_dining_floor_closed(b); end if;
  select * into d from public.dining_business_days
    where id = p_business_day_id and branch = b and status = 'OPEN' and rolled_over_at is null
      and business_date = private.downtown_business_date(clock_timestamp()) for update;
  if not found then raise exception 'BUSINESS_DATE_CHANGED'; end if;
  select * into previous from private.queen_day_reports where business_day_id = d.id;
  if p_revision is distinct from coalesce(previous.revision,0) or previous.recorded_at is not null
  then raise exception 'DAY_REPORT_CHANGED'; end if;

  closing_time := private.queen_shift_time(d.business_date,p_report->>'closed_at');
  for shift in select value from jsonb_array_elements(p_report->'shifts') loop
    if jsonb_typeof(shift) is distinct from 'object'
      or jsonb_typeof(shift->'name') is distinct from 'string'
      or char_length(shift->>'name') > 80 then raise exception 'INVALID_DAY_REPORT'; end if;
    server_name := trim(shift->>'name');
    started := private.queen_shift_time(d.business_date,shift->>'start');
    ended := private.queen_shift_time(d.business_date,shift->>'end');
    if server_name = '' and started is null and ended is null then continue; end if;
    if p_finalize and (server_name = '' or started is null or ended is null or ended <= started)
    then raise exception 'INVALID_SHIFT_TIME'; end if;
    entries := entries || jsonb_build_array(jsonb_build_object('name',server_name,'start',started,'end',ended));
  end loop;

  if p_finalize then
    -- Empty party list is mandatory. Never bulk-close a live table here.
    sealed := (private.apply_queen_business_day(b,'close',d.business_date,d.id,'{}'::bigint[])->>'closed_at')::timestamptz;
    if sealed is null then raise exception 'BUSINESS_DATE_CHANGED'; end if;
    closing_time := coalesce(closing_time, sealed);
  end if;
  insert into private.queen_day_reports
    (business_day_id, revision, needs, notes, shifts, closed_at, recorded_at, updated_at, updated_by)
  values (d.id, p_revision + 1, p_report->>'needs', p_report->>'notes', entries,
          closing_time, sealed, clock_timestamp(), auth.uid())
  on conflict (business_day_id) do update set
    revision = excluded.revision, needs = excluded.needs, notes = excluded.notes,
    shifts = excluded.shifts, closed_at = excluded.closed_at, recorded_at = excluded.recorded_at,
    updated_at = excluded.updated_at, updated_by = excluded.updated_by;
  return private.queen_report_json(d.id);
end;
$$;

create function public.save_queen_closing(
  p_branch text, p_business_day_id bigint, p_revision integer, p_report jsonb, p_finalize boolean
) returns jsonb language sql security invoker set search_path = ''
begin atomic
  select private.save_queen_closing(p_branch,p_business_day_id,p_revision,p_report,p_finalize);
end;

-- Record only a manager's explicitly confirmed, previously collected payments.
-- This never charges a card. Payment, QR release, menu and opening share one
-- transaction. Any stale snapshot, partial failure or replay cancels all writes.
create function private.open_dining_day_with_payments(
  p_branch text, p_business_date date, p_previous_days jsonb, p_menu_available jsonb, p_payments jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  b text := lower(trim(p_branch));
  reviewed jsonb;
  party jsonb;
  methods jsonb := p_payments;
  method text;
  allocations jsonb;
begin
  perform private.assert_dining_admin(b,array['admin','manager']);
  if b is null or b not in ('downtown','uptown') then raise exception 'Invalid branch'; end if;
  if jsonb_typeof(methods) is distinct from 'object' or methods = '{}'::jsonb
    then raise exception 'BUSINESS_DAY_PAYMENT_REVIEW'; end if;
  perform pg_advisory_xact_lock(hashtext('party-qr:' || b));
  perform pg_advisory_xact_lock(hashtext('dining-business-day:' || b));
  perform 1 from public.dining_parties where branch = b and status = 'ACTIVE' order by id for update;
  perform 1 from public.dining_business_days where branch = b and status = 'OPEN'
    order by business_date,id for update;
  if p_business_date is distinct from private.downtown_business_date(clock_timestamp())
    then raise exception 'BUSINESS_DATE_CHANGED'; end if;
  reviewed := private.queen_opening_days(b);
  if reviewed is distinct from p_previous_days then raise exception 'BUSINESS_DAY_TABLES_CHANGED'; end if;
  if exists (select 1 from jsonb_array_elements(reviewed) x where (x->>'business_date')::date >= p_business_date)
    then raise exception 'BUSINESS_DAY_ALREADY_OPEN'; end if;

  for party in select p.value from jsonb_array_elements(reviewed) d
    cross join lateral jsonb_array_elements(d.value->'parties') p
    where (p.value->>'remaining')::numeric > 0
  loop
    method := methods->>(party->>'id');
    if method is null or method not in ('card','cash') then raise exception 'BUSINESS_DAY_PAYMENT_REVIEW'; end if;
    select jsonb_agg(jsonb_build_object('orderItemId',item->'order_item_id','amount',item->'remaining'))
      into allocations
    from jsonb_array_elements(private.dining_party_balance_json((party->>'id')::bigint)->'items') item
    where (item->>'remaining')::numeric > 0;
    if jsonb_array_length(allocations) > 100 then raise exception 'BUSINESS_DAY_PAYMENT_SPLIT'; end if;
    if (select sum((a->>'amount')::numeric) from jsonb_array_elements(allocations) a)
       is distinct from (party->>'remaining')::numeric then raise exception 'BUSINESS_DAY_TABLES_CHANGED'; end if;
    perform private.dining_record_payment(b,(party->>'id')::bigint,null,method,gen_random_uuid(),allocations);
    methods := methods - (party->>'id');
  end loop;
  if methods <> '{}'::jsonb then raise exception 'BUSINESS_DAY_PAYMENT_REVIEW'; end if;
  return private.open_queen_business_day(b,p_business_date,private.queen_opening_days(b),p_menu_available);
end;
$$;

create function public.open_dining_day_with_payments(
  p_branch text, p_business_date date, p_previous_days jsonb, p_menu_available jsonb, p_payments jsonb
) returns jsonb language sql security invoker set search_path = ''
begin atomic
  select private.open_dining_day_with_payments(p_branch,p_business_date,p_previous_days,p_menu_available,p_payments);
end;

revoke all on function private.queen_report_json(bigint), private.queen_shift_time(date,text),
  private.queen_closing_review(text,bigint,date),
  private.save_queen_closing(text,bigint,integer,jsonb,boolean), public.save_queen_closing(text,bigint,integer,jsonb,boolean),
  private.open_dining_day_with_payments(text,date,jsonb,jsonb,jsonb), public.open_dining_day_with_payments(text,date,jsonb,jsonb,jsonb)
  from public, anon, authenticated, service_role;
grant execute on function private.save_queen_closing(text,bigint,integer,jsonb,boolean),
  public.save_queen_closing(text,bigint,integer,jsonb,boolean),
  private.open_dining_day_with_payments(text,date,jsonb,jsonb,jsonb), public.open_dining_day_with_payments(text,date,jsonb,jsonb,jsonb)
  to authenticated;
CREATE OR REPLACE FUNCTION private.king_branch_status(p_business_date date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $$
declare
  today date := private.downtown_business_date(statement_timestamp());
  target_date date := coalesce(p_business_date, today);
begin
  -- A King viewer session is separate from Queen staff and from King REF.
  if not admin.king_view_allowed() and (auth.uid() is null
     or not (coalesce(auth.jwt()->'amr', '[]'::jsonb) @> '[{"method":"password"}]'::jsonb)
     or not exists (
       select 1 from admin.admin_users a
       join auth.sessions s on s.user_id = a.user_id
       where a.user_id = auth.uid() and s.id::text = auth.jwt()->>'session_id'
         and (s.not_after is null or s.not_after > now())
     )) then
    raise exception 'KING_ADMIN_REQUIRED' using errcode = '42501';
  end if;
  if target_date > today then raise exception 'FUTURE_BUSINESS_DATE' using errcode = '22023'; end if;

  return (
    with days as (
      select id, branch, status, rolled_over_at, closed_by_auth_user_id
      from public.dining_business_days where business_date = target_date
    )
    select jsonb_agg(jsonb_build_object(
      'branch', b.branch, 'business_date', target_date, 'today', today, 'status', sales.status,
      'active_tables', occupancy.active_tables, 'active_guests', occupancy.active_guests,
      'parties', occupancy.parties, 'total', sales.total, 'paid', sales.paid,
      'drink_total', split.drink_total, 'food_total', split.food_total,
      'unclassified_total', sales.total - split.drink_total - split.food_total,
      'party_count', history.party_count, 'guest_count', history.guest_count,
      'visits', history.visits, 'voids', corrections.voids, 'products', split.products,
      'closing', (select private.queen_report_json(d.id) from days d
                  where d.branch = b.branch order by d.id desc limit 1)
    ) order by b.branch)
    from (values ('downtown'), ('uptown')) b(branch)
    cross join lateral (
      -- Today's floor can include guests still seated from an earlier day.
      select coalesce(sum(cardinality(t.codes)), 0) as active_tables,
             coalesce(sum(p.expected_guest_count), 0) as active_guests,
             coalesce(jsonb_agg(jsonb_build_object(
               'tables', t.codes, 'guests', p.expected_guest_count,
               'previous_day', d.business_date < target_date
             ) order by t.codes, p.id), '[]'::jsonb) as parties
      from public.dining_parties p
      left join public.dining_business_days d on d.id = p.business_day_id
      cross join lateral (
        select array(
          select td.table_code from public.dining_tables td
          where td.branch = b.branch and td.current_party_id = p.id order by td.table_code
        ) as codes
      ) t
      where target_date = today and p.branch = b.branch and p.status = 'ACTIVE'
    ) occupancy
    cross join lateral (
      -- Count today's visits as well as historical ones. Never count absorbed parties
      -- twice. Only history needs the per-visit table list in the response.
      select count(*) as party_count, coalesce(sum(p.expected_guest_count), 0) as guest_count,
             coalesce(jsonb_agg(jsonb_build_object(
               'at', p.created_at, 'guests', p.expected_guest_count, 'tables', array(
                 select distinct t.table_code from public.dining_party_tables pt
                 join public.dining_tables t on t.id = pt.table_id and t.branch = b.branch
                 where pt.party_id = p.id order by t.table_code
               )
             ) order by p.created_at desc, p.id desc) filter (where target_date < today), '[]'::jsonb) as visits
      from days d join public.dining_parties p on p.business_day_id = d.id and p.branch = d.branch
      where d.branch = b.branch and p.status in ('ACTIVE', 'CLOSED')
        and not exists (select 1 from private.queen_table_merges m where m.from_party_id = p.id)
    ) history
    cross join lateral (
      -- Each partial void has its own tax-inclusive ledger delta. Deletes and payment edits
      -- are separate actions. Never deduct these amounts again from dining_day_totals.
      select coalesce(jsonb_agg(jsonb_build_object(
        'at', a.created_at, 'order_id', a.request_id, 'table', r.table_code,
        'name', coalesce(nullif(i.name_ko, ''), nullif(i.name_en, ''), '메뉴'),
        'quantity', -a.quantity_delta, 'amount', -a.payable_delta,
        'reason', coalesce(nullif(a.request_payload->>'reason', ''), a.reason)
      ) order by a.created_at desc, a.id desc), '[]'::jsonb) as voids
      from days d join public.dining_order_item_adjustments a
        on a.business_day_id = d.id and a.branch = d.branch
      left join public.dining_order_items i on i.id = a.order_item_id
      left join public.dining_requests r on r.id = a.request_id and r.branch = a.branch
      where d.branch = b.branch and a.request_payload->>'action' = 'void'
    ) corrections
    cross join lateral (
      select case
               when target_date < today then case when count(*) = 0 then 'EMPTY' else 'HISTORY' end
               when bool_or(d.status = 'OPEN' and d.rolled_over_at is null) then 'OPEN'
               when bool_or(d.status = 'CLOSED' and
                 (d.rolled_over_at is null or d.closed_by_auth_user_id is not null)) then 'CLOSED'
               else 'READY'
             end as status,
             coalesce(sum(amounts.total), 0) as total,
             coalesce(sum(amounts.paid), 0) as paid
      from days d cross join lateral private.dining_day_totals(d.id) amounts
      where d.branch = b.branch
    ) sales
    cross join lateral (
      -- Keep Queen's ledger as the source of truth. Classify using the order-time
      -- menu snapshot so a later edit to a menu cannot change past sales. Like
      -- dining_request_current_summary, number every original row before dropping
      -- canceled items. A missing or mismatched snapshot stays unclassified.
      with original as (
        select i.id, i.menu_id, i.name_ko, i.name_en, i.quantity, i.status, i.payable_total,
          r.items -> ((row_number() over (partition by i.request_id order by i.id) - 1)::int) as snapshot
        from days d
        join public.dining_order_items i on i.business_day_id = d.id
        left join public.dining_requests r on r.id = i.request_id and r.branch = d.branch
        where d.branch = b.branch
      ), matched as (
        select i.*, case when i.snapshot->>'menuId' = i.menu_id then i.snapshot end as item
        from original i where i.status <> 'canceled'
      ), lines as (
        select i.id, coalesce('menu-' || nullif(i.item->>'variantMenuId', ''), i.menu_id) as product_id,
               coalesce(nullif(btrim(i.name_ko), ''), nullif(btrim(i.name_en), ''), i.menu_id, '메뉴') as name,
               coalesce(btrim(i.name_en), '') as name_en,
               case when lower(btrim(i.item->>'category')) not in ('', 'unassigned', 'uncategorized')
                    then btrim(i.item->>'category') else 'Unassigned' end as category,
               i.quantity + coalesce(a.quantity_delta, 0) as quantity,
               round(i.payable_total + coalesce(a.delta, 0), 2) as amount
        from matched i
        left join lateral (
          select sum(e.payable_delta) as delta, sum(e.quantity_delta) as quantity_delta
          from public.dining_order_item_adjustments e where e.order_item_id = i.id
        ) a on true
      ), servings as (
        -- Use the sold name, never today's editable menu. Older short names like
        -- 자몽 could be either a highball or a soju, so disambiguate by menu ID.
        -- House mixes, hot sake, soft drinks, add-ons and unknowns are not bottles.
        select l.*, case
          when category !~* 'drink|beverage' then '개'
          when name ~* '피처|피쳐|pitcher' then '피처'
          when name ~* '파인트|pint|하이볼|highball|와인|wine|예거밤|진 & 토닉|(럼|위스키) & 콜라'
            or product_id in ('menu-98','menu-101','menu-107','menu-198','menu-199','menu-200','menu-215') then '잔'
          when name ~* '생과일|fruit makgeolli|칵테일|cocktail|추가|add-on|무알콜|무알코올' then '개'
          when name ~* '샷|(^| )shot$' then '샷'
          when name ~* '^(1800 데킬라|앱솔루트|데킬라|캡틴 모건|바카디|예거마이스터|제임슨|그레이 구스|조니워커|헤네시|absolute?)$' then '샷'
          when name ~* '^(진|데킬라|앱솔루트|캡틴 모건|바카디|예거마이스터|제임슨|그레이 구스|조니워커 블랙 라벨) (375|750) *ml$' then '병'
          when name ~* '^(참이슬|처음처럼|진로이즈백|한라산|새로|새로 - 살구|chamisul fresh|saero)$|소주$|막걸리$|soju$|makgeolli$'
            or product_id in ('menu-173','menu-174','menu-175','menu-176','menu-177') then '병'
          when name ~* '^(하쿠츠루 드래프트|사유리 니고리|준마이 긴조|겟케이칸|코로나|하이네켄|삿포로|알렉산더 키스|스텔라|쿨스 라이트|버드와이저|캐네디언|블루|budweiser|canadian)$' then '병'
          else '개' end as unit
        from lines l
      ), products as (
        select category, unit, (array_agg(name order by id desc))[1] as name,
               (array_agg(name_en order by id desc))[1] as name_en,
               sum(quantity) as quantity, sum(amount) as amount
        from servings group by product_id, category, unit
      )
      select coalesce(sum(amount) filter (where category ~* 'drink|beverage'), 0) as drink_total,
             coalesce(sum(amount) filter (where category !~* 'drink|beverage' and category <> 'Unassigned'), 0) as food_total,
             coalesce(jsonb_agg(to_jsonb(p) order by quantity desc, name, unit)
                      filter (where quantity > 0), '[]'::jsonb) as products
      from products p
    ) split
  );
end;
$$;
