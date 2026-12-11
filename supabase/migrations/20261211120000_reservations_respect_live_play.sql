-- Bookings vs. a table that is being played right now.
--
-- A live session without a planned end used to be invisible to bookings:
-- the Mini App offered "now"/next-hour slots on a table people were playing
-- on, and bot_create_reservation accepted them. From now on a live session
-- blocks the table until its planned end, or -- open-ended play, or play
-- that ran past the planned end -- for the next hour from now.
--
-- Also: the bot's table board now carries each table's upcoming bookings
-- (next 24 hours) so the bot can show "бронь 21:00".

create or replace function public.session_busy_until(p_planned_end_at timestamptz)
returns timestamptz
language sql
stable
set search_path = public
as $$
  select case when p_planned_end_at > now() then p_planned_end_at else now() + interval '60 minutes' end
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

  select coalesce(jsonb_agg(jsonb_build_object('starts_at', starts_at, 'ends_at', ends_at, 'kind', kind)), '[]'::jsonb)
  into v_ranges
  from (
    select starts_at, ends_at, 'reservation' as kind
    from reservations
    where club_id = p_club_id and resource_id = p_resource_id
      and status in ('pending', 'confirmed', 'arrived')
      and starts_at < p_until and ends_at > p_from
    union all
    select started_at as starts_at, public.session_busy_until(planned_end_at) as ends_at, 'session' as kind
    from game_sessions
    where club_id = p_club_id and resource_id = p_resource_id
      and status in ('ACTIVE', 'PAUSED')
  ) x;

  return jsonb_build_object('ok', true, 'ranges', v_ranges);
end;
$$;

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
  v_ends_at timestamptz := p_starts_at + make_interval(mins => greatest(30, coalesce(p_minutes, 60)));
begin
  select * into v_resource from resources
  where id = p_resource_id and club_id = p_club_id and active;
  if not found then return jsonb_build_object('ok', false, 'reason', 'NO_RESOURCE'); end if;

  if p_starts_at < now() - interval '5 minutes' then
    return jsonb_build_object('ok', false, 'reason', 'IN_THE_PAST');
  end if;

  -- People are playing on it: same answer as a clash with another booking.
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
      starts_at, ends_at, status, source, comment
    )
    values (
      p_club_id, p_resource_id, v_customer.id,
      coalesce(nullif(trim(coalesce(p_name, '')), ''), v_customer.full_name, 'Гость'),
      coalesce(nullif(trim(coalesce(p_phone, '')), ''), v_customer.phone),
      p_starts_at, v_ends_at,
      'pending', 'BOT', 'Бронь из Telegram'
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
    'customer_name', v_res.customer_name,
    'customer_phone', v_res.phone
  );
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
             select coalesce(jsonb_agg(jsonb_build_object('starts_at', rv.starts_at, 'ends_at', rv.ends_at) order by rv.starts_at), '[]'::jsonb)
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

revoke all on function public.session_busy_until(timestamptz) from public, anon, authenticated;
grant execute on function public.session_busy_until(timestamptz) to service_role;
