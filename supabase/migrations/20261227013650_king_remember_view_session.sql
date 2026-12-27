-- Only an existing, unexpired King viewer token can renew its own lease.
create function admin.king_resume_view_session()
returns jsonb language plpgsql volatile security definer set search_path = ''
as $$
declare
  session_key bytea := admin.king_view_key();
  prior_expiry timestamptz;
begin
  -- Check wall time after acquiring the lock, including any wait for a concurrent logout.
  select expires_at into prior_expiry from admin.king_view_sessions
    where token_hash = session_key for update;
  if not found or prior_expiry <= clock_timestamp() then
    return jsonb_build_object('ok', false);
  end if;

  update admin.king_view_sessions
    set expires_at = clock_timestamp() + interval '720 hours'
    where token_hash = session_key;
  return jsonb_build_object('ok', true, 'expires_in', 2592000);
end;
$$;

create function public.king_resume_view_session()
returns jsonb language sql volatile security invoker set search_path = ''
begin atomic
  select admin.king_resume_view_session();
end;

revoke all on function admin.king_resume_view_session(), public.king_resume_view_session()
  from public, anon, authenticated, service_role;
grant execute on function admin.king_resume_view_session(), public.king_resume_view_session() to anon;

-- Changing or removing the shared PIN signs out existing viewers on every device.
create function admin.revoke_king_view_sessions()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if tg_op = 'DELETE' or old.pin_hash is distinct from new.pin_hash then
    delete from admin.king_view_sessions;
  end if;
  return null;
end;
$$;
revoke all on function admin.revoke_king_view_sessions() from public, anon, authenticated, service_role;

create trigger revoke_king_view_sessions
after update of pin_hash or delete on admin.king_view_config
for each row execute function admin.revoke_king_view_sessions();
