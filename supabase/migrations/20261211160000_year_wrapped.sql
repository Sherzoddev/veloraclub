-- «Мой 2026»: a client's year in the club, for the bot's year-in-review card.
--
-- Counts the visits the club can tie to the client (the session or its
-- order carries the customer: the card was shown at the till). A night that
-- runs past midnight counts as the evening it started (local day shifted by
-- 6 hours); sessions shorter than 2 minutes (opened by mistake) are left
-- out. Raw numbers only; the bot picks the title and the wording.

create or replace function public.bot_year_wrapped(p_club_id uuid, p_tg_id bigint, p_year int)
returns jsonb
language plpgsql
stable security definer
set search_path = public
as $$
declare
  v_tz text;
  v_customer customers%rowtype;
  v_from timestamptz;
  v_until timestamptz;
  v_result jsonb;
begin
  select coalesce(timezone, 'Asia/Tashkent') into v_tz from clubs where id = p_club_id;
  select * into v_customer from customers where club_id = p_club_id and telegram_id = p_tg_id limit 1;
  if not found then return jsonb_build_object('ok', false, 'reason', 'NO_CARD'); end if;

  v_from := make_timestamptz(p_year, 1, 1, 6, 0, 0, v_tz);
  v_until := make_timestamptz(p_year + 1, 1, 1, 6, 0, 0, v_tz);

  with s as (
    select coalesce(gs.customer_id, o.customer_id) as customer_id, gs.resource_id, gs.started_at, gs.ended_at,
           greatest(0, extract(epoch from gs.ended_at - gs.started_at)::int - coalesce(gs.paused_seconds, 0)) as seconds,
           ((gs.started_at at time zone v_tz) - interval '6 hours') as evening
    from game_sessions gs
    left join orders o on o.id = gs.order_id
    where gs.club_id = p_club_id and gs.ended_at is not null
      and gs.started_at >= v_from and gs.started_at < v_until
      and coalesce(gs.customer_id, o.customer_id) is not null
      -- a session opened by mistake and closed right away is not a visit
      and gs.ended_at - gs.started_at >= interval '2 minutes'
  ),
  mine as (select * from s where customer_id = v_customer.id),
  totals as (
    select customer_id, sum(seconds) as sec, rank() over (order by sum(seconds) desc) as rk
    from s group by customer_id
  )
  select jsonb_build_object(
    'ok', true,
    'year', p_year,
    'name', v_customer.full_name,
    'card_token', v_customer.card_token,
    'member_since', v_customer.created_at,
    'stats', (select jsonb_build_object(
        'sessions', count(*),
        'visits', count(distinct evening::date),
        'seconds', coalesce(sum(seconds), 0),
        'longest_seconds', coalesce(max(seconds), 0),
        'first_visit', min(started_at)) from mine),
    'favorite_table', (select jsonb_build_object('name', r.name, 'seconds', x.sec, 'visits', x.n)
        from (select resource_id, sum(seconds) sec, count(*) n from mine group by resource_id order by 2 desc limit 1) x
        join resources r on r.id = x.resource_id),
    -- ISO weekday (1 = Monday) of the evening the client comes most often.
    'favorite_weekday', (select extract(isodow from evening)::int from mine group by 1 order by count(*) desc, 1 limit 1),
    -- The latest the client ever left, measured from 06:00 so 03:10 beats 23:50.
    'latest_leave', (select ended_at from mine order by ((ended_at at time zone v_tz) - interval '6 hours')::time desc limit 1),
    'rank', (select rk from totals where customer_id = v_customer.id),
    'players', (select count(*) from totals),
    'friends', (select count(*) from customer_referrals
        where club_id = p_club_id and referrer_customer_id = v_customer.id
          and coalesce(linked_at, invited_at) >= v_from and coalesce(linked_at, invited_at) < v_until)
  ) into v_result;

  return v_result;
end;
$$;

revoke all on function public.bot_year_wrapped(uuid, bigint, int) from public, anon, authenticated;
grant execute on function public.bot_year_wrapped(uuid, bigint, int) to service_role;
