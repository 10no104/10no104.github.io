-- Expand the reusable number pool. Preserve current assignments and order history.
-- Do not wait behind a busy checkout or partially update the validation rules.
do $expand_qrs$
declare
  target regprocedure;
  definition text;
  updated_definition text;
begin
  perform set_config('lock_timeout', '3s', true);

  alter table public.dining_tables
    drop constraint dining_tables_qr_check,
    add constraint dining_tables_qr_check
      check (qr_number is null or qr_number between 1 and 40);

  alter table public.dining_party_qrs
    drop constraint dining_party_qrs_number_check,
    add constraint dining_party_qrs_number_check check (qr_number between 1 and 40);

  alter table public.dining_qr_sessions
    drop constraint dining_qr_sessions_number_check,
    add constraint dining_qr_sessions_number_check check (qr_number between 1 and 40);

  alter table public.dining_requests
    drop constraint dining_requests_qr_number_check,
    add constraint dining_requests_qr_number_check
      check (qr_number is null or qr_number between 1 and 40);

  -- Patch only the range guards in the installed implementations. Keep the
  -- staff/guest wrappers, execution grants and checkout logic intact.
  foreach target in array array[
    'public.assign_dining_qr_session(text,integer,text)'::regprocedure,
    'public.assign_dining_table_qr(text,text,integer)'::regprocedure,
    'public.dining_impl_configure_party_qrs(text,text[],integer[],bigint)'::regprocedure,
    'public.dining_impl_reset_qr_session(text,integer)'::regprocedure,
    'public.dining_impl_resolve_guest(text,integer,uuid,jsonb,text)'::regprocedure,
    'public.dining_impl_submit_request(text,integer,uuid,text,text,text,jsonb)'::regprocedure
  ] loop
    definition := pg_get_functiondef(target);
    updated_definition := replace(definition,
      'p_qr_number not between 1 and 10 then', 'p_qr_number not between 1 and 40 then');
    updated_definition := replace(updated_definition,
      'selected_qr not between 1 and 10 then', 'selected_qr not between 1 and 40 then');
    updated_definition := replace(updated_definition,
      'QR number must be between 1 and 10', 'QR number must be between 1 and 40');

    if updated_definition !~ '(p_qr_number|selected_qr) not between 1 and 40 then' then
      raise exception 'Unexpected QR validation in %', target;
    end if;
    if updated_definition <> definition then
      execute updated_definition;
    end if;
  end loop;
end;
$expand_qrs$;
