-- Party 11 has a three-way split with two cents of rounding. Party 12 is paid in cash.
-- 13 is active, 14 empty, 15 partly paid and 21 belongs to the other branch.
INSERT INTO public.dining_business_days(id,branch,business_date) VALUES
 (101,'downtown','2026-06-20'),(102,'uptown','2026-06-20');
INSERT INTO public.dining_parties(id,branch,status,business_day_id,closed_at) VALUES
 (11,'downtown','CLOSED',101,now()),(12,'downtown','CLOSED',101,now()),(13,'downtown','ACTIVE',101,null),
 (21,'uptown','CLOSED',102,now()),(14,'downtown','CLOSED',101,now()),(15,'downtown','CLOSED',101,now());
INSERT INTO public.dining_requests(id,party_id,branch,table_code,business_day_id)
 SELECT 1000+id,id,branch,'A1',business_day_id FROM public.dining_parties;
INSERT INTO public.dining_requests(id,party_id,branch,table_code,business_day_id,kind)
 VALUES (1101,11,'downtown','A1',101,'order'), (1102,11,'downtown','A1',101,'service');
INSERT INTO public.dining_order_items(id,party_id,request_id,menu_id,name_en,unit_price,quantity,payable_total,business_day_id,branch)
 SELECT 2000+id,id,1000+id,'menu-1','Mock soup',case id when 11 then 3.34 else 24 end,1,
        case id when 11 then 3.34 else 24 end,business_day_id,branch FROM public.dining_parties WHERE id <> 14;
INSERT INTO public.dining_order_items(id,party_id,request_id,menu_id,name_en,unit_price,quantity,payable_total,business_day_id,branch)
 VALUES (3011,11,1011,'menu-2','Mock rice',6.66,1,6.66,101,'downtown');
INSERT INTO public.dining_payments(id,branch,business_day_id,party_id,amount,payment_method,idempotency_key,request_payload,recorded_by_auth_user_id)
 SELECT 4000+id,branch,business_day_id,id,CASE id WHEN 11 THEN 3.34 ELSE 24 END,'cash',gen_random_uuid(),'{}','00000000-0000-4000-8000-000000000001'
 FROM public.dining_parties WHERE id <> 14;
INSERT INTO public.dining_payments(id,branch,business_day_id,party_id,amount,payment_method,idempotency_key,request_payload,recorded_by_auth_user_id)
 VALUES (5011,'downtown',101,11,3.33,'card',gen_random_uuid(),'{}','00000000-0000-4000-8000-000000000001'),
        (6011,'downtown',101,11,3.33,'card',gen_random_uuid(),'{}','00000000-0000-4000-8000-000000000001');
INSERT INTO public.dining_payment_allocations(payment_id,order_item_id,amount)
 SELECT id,2000+party_id,amount FROM public.dining_payments WHERE id < 5000 AND id<>4011;
INSERT INTO public.dining_payment_allocations(payment_id,order_item_id,amount) VALUES
 (4011,2011,1.12),(4011,3011,2.22),(5011,2011,1.11),(5011,3011,2.22),(6011,2011,1.11),(6011,3011,2.22);
INSERT INTO private.dining_split_receipts(payment_id,rounding_cents,plan)
 VALUES (4011,0,'{"count":3,"active":0,"groups":[{"id":0,"index":0,"cents":1000,"owners":[1,2,3],"lines":[{"id":2011,"cents":334},{"id":3011,"cents":666}]}]}'),
        (5011,1,'{"count":3,"active":1,"groups":[{"id":0,"index":0,"cents":1000,"owners":[-1,2,3],"lines":[{"id":2011,"cents":334},{"id":3011,"cents":666}]}]}'),
        (6011,1,'{"count":3,"active":2,"groups":[{"id":0,"index":0,"cents":1000,"owners":[-1,-2,3],"lines":[{"id":2011,"cents":334},{"id":3011,"cents":666}]}]}');
INSERT INTO public.dining_order_items(id,party_id,request_id,menu_id,name_en,unit_price,quantity,payable_total,business_day_id,branch)
 VALUES (3015,15,1015,'menu-2','Mock rice',5,1,5,101,'downtown');
