-- Cover the new audit foreign keys reported by the Supabase performance advisor.

create index if not exists dining_order_item_adjustments_request_idx
  on public.dining_order_item_adjustments (request_id, id);

create index if not exists dining_order_item_adjustments_adjusted_by_idx
  on public.dining_order_item_adjustments (adjusted_by_auth_user_id, created_at desc)
  where adjusted_by_auth_user_id is not null;

create index if not exists dining_requests_created_by_staff_idx
  on public.dining_requests (created_by_staff_auth_user_id, created_at desc)
  where created_by_staff_auth_user_id is not null;
