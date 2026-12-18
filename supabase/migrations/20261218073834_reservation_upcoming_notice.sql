-- Only updated guest forms can offer the choice. Older clients and staff
-- keep the usual create flow, including the exact duplicate constraint.
create or replace function booking.create_booking(p_branch text,p_data jsonb,p_staff boolean)
returns jsonb language plpgsql set search_path = '' as $$
declare
  r booking.reservations;
  exact_match boolean;
begin
  if p_branch is null or p_branch not in ('downtown','uptown') then raise exception 'invalid_booking'; end if;
  r := booking.form_values(p_data,p_staff,r);
  if not p_staff then
    -- Serialize only online creates for the same normalized number, across locations.
    perform pg_advisory_xact_lock(hashtextextended('booking:'||booking.digits(r.phone),0));
    if (select count(*) from booking.reservations x
        where x.phone_key=booking.digits(r.phone) and x.submitted_online
          and x.created_at>now()-interval '10 minutes') >= 3 then
      return '{"error":"booking_limit"}';
    end if;
    if p_data->>'upcoming_check' = 'ask' then
      -- No guest details leave the server. bool_or is null for no future match.
      select bool_or(x.branch=p_branch and x.booking_date=r.booking_date
                     and x.slot=r.slot and x.guests=r.guests)
        into exact_match
        from booking.reservations x
       where x.phone_key=booking.digits(r.phone) and x.status<>'removed'
         and (x.booking_date+x.slot) at time zone 'America/Toronto' > now()
         and lower(regexp_replace(btrim(x.guest_name),'\s+',' ','g'))
             = lower(regexp_replace(btrim(r.guest_name),'\s+',' ','g'));
      if exact_match then return '{"duplicate":true}'; end if;
      if exact_match is false then return '{"upcoming":true}'; end if;
    end if;
    r.review_reason := booking.screen_request(r.guest_name,r.notes,r.guests,p_data->>'contact_website');
  end if;
  insert into booking.reservations(branch,booking_date,slot,guests,guest_name,phone,notes,status,
                                   alert_status,alert_type,submitted_online,review_reason)
  values(p_branch,r.booking_date,r.slot,r.guests,r.guest_name,r.phone,r.notes,
    case when p_staff then 'active' else 'pending' end,
    case when p_staff or r.review_reason is not null then 'confirmed' else 'pending' end,
    case when p_staff or r.review_reason is not null then '' else 'new' end,
    not p_staff, r.review_reason)
  on conflict do nothing returning * into r;
  if not found then return jsonb_build_object('duplicate',true); end if;
  return jsonb_build_object('saved',true);
end
$$;
