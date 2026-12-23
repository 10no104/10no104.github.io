-- Party 12 already has two tables, and 24 has thirty. The old open
-- day and closed day model visits that must never join a different ledger.
INSERT INTO public.dining_business_days (id, branch, business_date, rolled_over_at) VALUES
  (1, 'downtown', '2026-05-15', null), (2, 'downtown', '2026-05-14', now()),
  (3, 'uptown', '2026-05-15', null);
INSERT INTO public.dining_business_days (id, branch, business_date, status, closed_at)
  VALUES (4, 'downtown', '2026-05-13', 'CLOSED', now());

INSERT INTO public.dining_parties (id, branch, business_day_id, expected_guest_count)
  SELECT n, CASE WHEN n >= 30 THEN 'uptown' ELSE 'downtown' END,
    CASE WHEN n >= 30 THEN 3 WHEN n = 21 THEN 2 WHEN n IN (22,23) THEN 4 ELSE 1 END,
    CASE WHEN n % 2 = 1 THEN 2 ELSE 3 END
  FROM unnest(ARRAY[11,12,13,14,15,16,17,18,21,22,23,24,31,32]) n;
INSERT INTO public.dining_tables (id, branch, current_party_id, table_code)
  SELECT 100+id, branch, id, 'A'||id FROM public.dining_parties;
INSERT INTO public.dining_tables (id, branch, current_party_id, table_code)
  VALUES (119, 'downtown', 12, 'B12');
-- Party 24 is already at the 30-table limit.
INSERT INTO public.dining_tables (id, branch, current_party_id, table_code)
  SELECT 1000+n, 'downtown', 24, 'C'||n FROM generate_series(1,29) n;
INSERT INTO public.dining_party_tables (id, party_id, table_id)
  SELECT 100+id, current_party_id, id FROM public.dining_tables;
INSERT INTO public.dining_party_qrs (branch, party_id, table_id, qr_number)
  SELECT branch, id, id+100, id FROM public.dining_parties WHERE id < 20;
INSERT INTO public.dining_qr_sessions (id, branch, qr_number, table_code)
  SELECT 300+id, branch, id, 'A'||id FROM public.dining_parties WHERE id < 20;
INSERT INTO public.dining_guests (id, display_code, branch, party_id, current_table_id)
  SELECT gen_random_uuid(), 'TEST'||chr(65+id::int), branch, id, 100+id
  FROM public.dining_parties WHERE id < 20;

INSERT INTO public.dining_requests (id, branch, business_day_id, table_code, table_id, party_id,
  guest_id, qr_number, qr_session_id, kind, request_type, status, items, item_count, subtotal, tax, total)
  SELECT 400+p.id, p.branch, p.business_day_id, 'A'||p.id, 100+p.id, p.id, g.id, p.id, 300+p.id,
    'order', 'order', 'preparing', '[{"menuId":"menu-1","quantity":2,"note":"Mild"}]', 2, 10, 1.3, 11.3
  FROM public.dining_parties p JOIN public.dining_guests g ON g.party_id = p.id;
INSERT INTO public.dining_requests (id, branch, business_day_id, table_code, table_id, party_id,
  qr_number, qr_session_id, kind, request_type, added_by, source)
  VALUES (490, 'downtown', 1, 'A12', 112, 12, 12, 312, 'service', 'server', 'system', 'qr-server-call');
INSERT INTO public.dining_order_items (id, request_id, business_day_id, guest_id, table_id, party_id,
  menu_id, quantity, unit_price, line_total, payable_total, status, served_quantity, note)
  SELECT 500+party_id, id, business_day_id, guest_id, table_id, party_id, 'menu-1',
    2, 5, 10, total, status, 1, 'Mild' FROM public.dining_requests WHERE kind = 'order';
INSERT INTO public.dining_notifications (branch, guest_id, table_id, party_id, request_id, notification_type, title)
  SELECT branch, guest_id, table_id, party_id, id, 'COOKING', 'In progress'
  FROM public.dining_requests WHERE kind = 'order';

-- Parties 13 and 17 have a partial payment, 15 and 18 a quantity adjustment.
INSERT INTO public.dining_payments (id, branch, business_day_id, party_id, amount, payment_method, idempotency_key, request_payload)
  SELECT 600+n, 'downtown', 1, n, 3.76, 'card', gen_random_uuid(), '{}' FROM unnest(ARRAY[13,17]) n;
INSERT INTO public.dining_payment_allocations (payment_id, order_item_id, amount)
  SELECT id, 500+party_id, amount FROM public.dining_payments;
INSERT INTO private.dining_split_receipts (payment_id, rounding_cents, plan)
  SELECT id, 1, jsonb_build_object('count', 3, 'active', 2, 'groups', jsonb_build_array(
    jsonb_build_object('id', 500+party_id, 'index', 0, 'cents', 1130, 'owners', ARRAY[1,2,3])))
  FROM public.dining_payments;
INSERT INTO public.dining_order_item_adjustments (branch, business_day_id, party_id, request_id, order_item_id,
  quantity_before, quantity_delta, quantity_after, payable_before, payable_delta, payable_after,
  reason, idempotency_key, request_payload)
  SELECT 'downtown', 1, n, 400+n, 500+n, 2, -1, 1, 11.3, -5.65, 5.65, 'Removed one',
    gen_random_uuid(), '{"action":"delete"}' FROM unnest(ARRAY[15,18]) n;
