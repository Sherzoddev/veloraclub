-- "VIP тариф" bookings: the table is held from the chosen time with no end
-- known in advance (people play anything from one hour to five).
--
-- * reservations.open_ended marks such a booking. ends_at still exists (the
--   exclusion constraint and every overlap check need one): 12 hours after
--   the start, or the start of the next booking on that table if sooner --
--   then it is an ordinary bounded booking ("19:00–21:00").
-- * The bot books VIP by passing p_minutes = null; the Mini App keeps its
--   chosen durations.
-- * A booking whose guest has not come is cancelled after 30 minutes
--   instead of 15 (reservation-sweeper edge function).

alter table public.reservations add column if not exists open_ended boolean not null default false;

create or replace function public.bot_create_reservation(
  p_club_id uuid, p_tg_id bigint, p_resource_id uuid, p_starts_at timestamptz,
  p_minutes integer, p_name text, p_phone text
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_customer customers%rowtype;
  v_res reservations%rowtype;
  v_resource resources%rowtype;
  v_vip boolean := p_minutes is null or p_minutes <= 0;
  v_next timestamptz;
  v_ends_at timestamptz;
begin
  select * into v_resource from resources
  where id = p_resource_id and club_id = p_club_id and active;
  if not found then return jsonb_build_object('ok', false, 'reason', 'NO_RESOURCE'); end if;

  if p_starts_at < now() - interval '5 minutes' then
    return jsonb_build_object('ok', false, 'reason', 'IN_THE_PAST');
  end if;

  if v_vip then
    select min(starts_at) into v_next from reservations
    where club_id = p_club_id and resource_id = p_resource_id
      and status in ('pending', 'confirmed', 'arrived') and starts_at > p_starts_at;
    if v_next is not null and v_next < p_starts_at + interval '30 minutes' then
      return jsonb_build_object('ok', false, 'reason', 'BUSY');
    end if;
    v_ends_at := least(p_starts_at + interval '12 hours', coalesce(v_next, 'infinity'::timestamptz));
    v_vip := v_ends_at = p_starts_at + interval '12 hours';
  else
    v_ends_at := p_starts_at + make_interval(mins => greatest(30, p_minutes));
  end if;

  if exists (
    select 1 from game_sessions
    where club_id = p_club_id and resource_id = p_resource_id and status in ('ACTIVE', 'PAUSED')
      and tstzrange(started_at, public.session_busy_until(planned_end_at)) && tstzrange(p_starts_at, v_ends_at)
  ) then
    return jsonb_build_object('ok', false, 'reason', 'BUSY');
  end if;

  select * into v_customer from customers where club_id = p_club_id and telegram_id = p_tg_id limit 1;

  begin
    insert into reservations (
      club_id, resource_id, customer_id, customer_name, phone,
      starts_at, ends_at, status, source, comment, open_ended
    )
    values (
      p_club_id, p_resource_id, v_customer.id,
      coalesce(nullif(trim(coalesce(p_name, '')), ''), v_customer.full_name, 'Гость'),
      coalesce(nullif(trim(coalesce(p_phone, '')), ''), v_customer.phone),
      p_starts_at, v_ends_at,
      'pending', 'BOT', case when v_vip then 'Бронь из Telegram · VIP тариф' else 'Бронь из Telegram' end, v_vip
    )
    returning * into v_res;
  exception when exclusion_violation then
    return jsonb_build_object('ok', false, 'reason', 'BUSY');
  end;

  return jsonb_build_object(
    'ok', true,
    'reservation_id', v_res.id,
    'resource_name', v_resource.name,
    'starts_at', v_res.starts_at,
    'ends_at', v_res.ends_at,
    'open_ended', v_res.open_ended,
    'customer_name', v_res.customer_name,
    'customer_phone', v_res.phone
  );
end;
$$;

create or replace function public.bot_resource_busy_ranges(
  p_club_id uuid, p_resource_id uuid, p_from timestamptz, p_until timestamptz
) returns jsonb
language plpgsql
stable security definer
set search_path = public
as $$
declare
  v_exists boolean;
  v_ranges jsonb;
begin
  select exists(
    select 1 from resources
    where id = p_resource_id and club_id = p_club_id and active and archived_at is null
  ) into v_exists;

  if not v_exists then
    return jsonb_build_object('ok', false);
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'starts_at', starts_at, 'ends_at', ends_at, 'kind', kind, 'open_ended', open_ended)), '[]'::jsonb)
  into v_ranges
  from (
    select starts_at, ends_at, 'reservation' as kind, open_ended
    from reservations
    where club_id = p_club_id and resource_id = p_resource_id
      and status in ('pending', 'confirmed', 'arrived')
      and starts_at < p_until and ends_at > p_from
    union all
    select started_at as starts_at, public.session_busy_until(planned_end_at) as ends_at, 'session' as kind, false
    from game_sessions
    where club_id = p_club_id and resource_id = p_resource_id
      and status in ('ACTIVE', 'PAUSED')
  ) x;

  return jsonb_build_object('ok', true, 'ranges', v_ranges);
end;
$$;

create or replace function public.bot_resource_board(p_club_id uuid)
returns jsonb
language plpgsql
stable security definer
set search_path = public
as $$
declare v_rows jsonb;
begin
  select coalesce(jsonb_agg(row_to_json(t) order by t.family, t.sort_order, t.number), '[]'::jsonb)
  into v_rows
  from (
    select r.id, r.name, r.number, r.sort_order,
           rt.family,
           r.status = 'FREE' as is_free,
           r.status,
           coalesce(tf.price_per_hour, 0) as price_per_hour,
           gs.started_at,
           gs.planned_end_at,
           (
             select coalesce(jsonb_agg(jsonb_build_object(
               'starts_at', rv.starts_at, 'ends_at', rv.ends_at, 'open_ended', rv.open_ended) order by rv.starts_at), '[]'::jsonb)
             from reservations rv
             where rv.club_id = r.club_id and rv.resource_id = r.id
               and rv.status in ('pending', 'confirmed')
               and rv.ends_at > now() and rv.starts_at < now() + interval '24 hours'
           ) as reservations
    from resources r
    join resource_types rt on rt.id = r.resource_type_id
    left join tariffs tf on tf.id = r.default_tariff_id
    left join game_sessions gs on gs.resource_id = r.id and gs.status in ('ACTIVE', 'PAUSED')
    join clubs c on c.id = r.club_id
    where r.club_id = p_club_id and r.active
      and case when rt.family = 'BILLIARD' then c.has_billiard else c.has_playstation end
  ) t;
  return v_rows;
end;
$$;

