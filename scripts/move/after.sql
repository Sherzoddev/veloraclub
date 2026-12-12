-- Run on the NEW project right after the data is restored.
-- :old and :new are the project refs (psql -v old=... -v new=...).

-- Realtime: the tables the cash desk listens to.
do $$
declare t text;
begin
  foreach t in array array['resources','game_sessions','customers','reservations',
                           'waitlist_entries','customer_coupons'] loop
    if not exists (select 1 from pg_publication_tables
                   where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

-- Links to pictures and functions point at the new project.
update public.products  set image_url = replace(image_url, :'old', :'new') where image_url like '%' || :'old' || '%';
update public.resources set photo_url = replace(photo_url, :'old', :'new') where photo_url like '%' || :'old' || '%';
update public.promotions set photo_url = replace(photo_url, :'old', :'new') where photo_url like '%' || :'old' || '%';
update public.clubs set logo_url = replace(logo_url, :'old', :'new') where logo_url like '%' || :'old' || '%';
update public.clubs set bot_welcome_photo_url = replace(bot_welcome_photo_url, :'old', :'new')
  where bot_welcome_photo_url like '%' || :'old' || '%';

-- Every database function that still names the old project.
select set_config('move.old', :'old', false), set_config('move.new', :'new', false);
do $$
declare f record;
begin
  for f in select p.oid from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and p.prokind = 'f'
             and pg_get_functiondef(p.oid) like '%' || current_setting('move.old') || '%' loop
    execute replace(pg_get_functiondef(f.oid), current_setting('move.old'), current_setting('move.new'));
  end loop;
end $$;
