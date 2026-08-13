-- Cover ledger foreign keys used by guest/auth cleanup and staff attribution.

create index if not exists dining_business_days_opened_by_idx
  on public.dining_business_days (opened_by_auth_user_id)
  where opened_by_auth_user_id is not null;

create index if not exists dining_business_days_closed_by_idx
  on public.dining_business_days (closed_by_auth_user_id)
  where closed_by_auth_user_id is not null;

create index if not exists dining_payments_payer_guest_idx
  on public.dining_payments (payer_guest_id)
  where payer_guest_id is not null;

create index if not exists dining_payments_recorded_by_auth_user_idx
  on public.dining_payments (recorded_by_auth_user_id)
  where recorded_by_auth_user_id is not null;
