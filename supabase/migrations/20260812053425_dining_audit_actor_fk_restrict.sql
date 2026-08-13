-- Audit actors must remain attributable. Deleting an Auth user must never
-- rewrite append-only Payment or Order Item Adjustment ledger rows.

alter table public.dining_payments
  drop constraint if exists dining_payments_recorded_by_auth_user_id_fkey,
  add constraint dining_payments_recorded_by_auth_user_id_fkey
    foreign key (recorded_by_auth_user_id) references auth.users (id) on delete restrict;

alter table public.dining_requests
  drop constraint if exists dining_requests_created_by_staff_auth_user_id_fkey,
  add constraint dining_requests_created_by_staff_auth_user_id_fkey
    foreign key (created_by_staff_auth_user_id) references auth.users (id) on delete restrict;

alter table public.dining_order_item_adjustments
  drop constraint if exists dining_order_item_adjustments_adjusted_by_auth_user_id_fkey,
  add constraint dining_order_item_adjustments_adjusted_by_auth_user_id_fkey
    foreign key (adjusted_by_auth_user_id) references auth.users (id) on delete restrict;

comment on column public.dining_payments.recorded_by_auth_user_id is
  'Immutable PIN staff actor. Auth identity deactivation is allowed; actor row deletion is restricted.';
comment on column public.dining_requests.created_by_staff_auth_user_id is
  'PIN staff actor that created a manual order. Auth identity deactivation is allowed; actor row deletion is restricted.';
comment on column public.dining_order_item_adjustments.adjusted_by_auth_user_id is
  'Immutable PIN staff actor. Auth identity deactivation is allowed; actor row deletion is restricted.';
