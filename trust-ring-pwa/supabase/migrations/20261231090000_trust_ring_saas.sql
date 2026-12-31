-- Khy 信任环 SaaS 化：账号资料、管理员身份、同账号设备与信任关系云同步

-- ── 用户与管理员（平台迁移模板第 7 节）──────────────────────────────────────
create table profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  phone text unique,
  email text unique,
  nickname text not null default '',
  is_admin boolean not null default false,
  password_set_at timestamptz,
  onboarded_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint profiles_identity_present check (coalesce(phone, '') <> '' or coalesce(email, '') <> '')
);

create function handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if coalesce(new.phone, '') <> '' then
    insert into profiles (id, phone, email, nickname)
    values (new.id, new.phone, nullif(lower(coalesce(new.email, '')), ''), coalesce(new.raw_user_meta_data ->> 'nickname', ''))
    on conflict (id) do nothing;
  elsif coalesce(new.email, '') <> '' then
    insert into profiles (id, email, nickname)
    values (new.id, lower(new.email), coalesce(new.raw_user_meta_data ->> 'nickname', ''))
    on conflict (id) do nothing;
  end if;
  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function handle_new_user();

create function handle_user_updated() returns trigger
language plpgsql security definer as $$
begin
  if coalesce(new.phone, '') = '' and coalesce(new.email, '') = '' then
    return new;
  end if;
  update profiles
     set phone = nullif(coalesce(new.phone, ''), ''),
         email = nullif(lower(coalesce(new.email, '')), ''),
         nickname = coalesce(new.raw_user_meta_data ->> 'nickname', ''),
         updated_at = now()
   where id = new.id;
  if not found then
    insert into profiles (id, phone, email, nickname)
    values (new.id,
            nullif(coalesce(new.phone, ''), ''),
            nullif(lower(coalesce(new.email, '')), ''),
            coalesce(new.raw_user_meta_data ->> 'nickname', ''))
    on conflict (id) do nothing;
  end if;
  return new;
end;
$$;

create trigger on_auth_user_updated
  after update on auth.users
  for each row
  when (
    coalesce(new.raw_user_meta_data ->> 'nickname', '') is distinct from coalesce(old.raw_user_meta_data ->> 'nickname', '')
    or coalesce(new.email, '') is distinct from coalesce(old.email, '')
    or coalesce(new.phone, '') is distinct from coalesce(old.phone, '')
  )
  execute function handle_user_updated();

alter table profiles enable row level security;

create policy "users read own profile" on profiles
  for select using (auth.uid() = id);
create policy "users insert own profile" on profiles
  for insert with check (auth.uid() = id and is_admin = false);
create policy "users update own profile" on profiles
  for update using (auth.uid() = id) with check (auth.uid() = id and is_admin = false);

create function is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from profiles
    where id = auth.uid() and is_admin
  );
$$;

create policy "admins read all profiles" on profiles
  for select using (is_admin());
create policy "admins update profiles" on profiles
  for update using (is_admin());

create function claim_admin() returns boolean
language plpgsql security definer set search_path = public as $$
declare claimed boolean := false;
begin
  if auth.uid() is null then return false; end if;
  perform pg_advisory_xact_lock(hashtext('claim_admin'));
  if exists (
    select 1 from profiles
    where is_admin
      and coalesce(phone, '') not like '+8600%'
      and coalesce(email, '') not like 'dev-admin+%@ai-builder.local'
  ) then return false; end if;
  update profiles set is_admin = true, updated_at = now() where id = auth.uid();
  claimed := found;
  return claimed;
end;
$$;
grant execute on function claim_admin() to authenticated;

create index profiles_created_at_idx on profiles (created_at desc);

-- ── 信任环：账号设备与信任关系云同步 ────────────────────────────────────────
create table trust_devices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  device_key text not null,
  name text not null default '',
  device_type text not null default 'phone' check (device_type in ('phone', 'tablet', 'pc', 'earbuds', 'watch')),
  os text not null default 'unknown',
  last_seen_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, device_key)
);

alter table trust_devices enable row level security;

create policy "owner reads own trust_devices" on trust_devices
  for select using (auth.uid() = user_id);
create policy "owner inserts own trust_devices" on trust_devices
  for insert with check (auth.uid() = user_id);
create policy "owner updates own trust_devices" on trust_devices
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "owner deletes own trust_devices" on trust_devices
  for delete using (auth.uid() = user_id);
create policy "admins read all trust_devices" on trust_devices
  for select using (is_admin());

create index trust_devices_user_idx on trust_devices (user_id, last_seen_at desc);

create table trust_links (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  device_key text not null,
  peer_key text not null,
  peer_name text not null default '',
  peer_type text not null default 'pc' check (peer_type in ('phone', 'tablet', 'pc', 'earbuds', 'watch')),
  peer_os text not null default 'unknown',
  transport text not null default 'cloud' check (transport in ('ble', 'p2p', 'local', 'host', 'cloud')),
  trusted_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, device_key, peer_key)
);

alter table trust_links enable row level security;

create policy "owner reads own trust_links" on trust_links
  for select using (auth.uid() = user_id);
create policy "owner inserts own trust_links" on trust_links
  for insert with check (auth.uid() = user_id);
create policy "owner updates own trust_links" on trust_links
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "owner deletes own trust_links" on trust_links
  for delete using (auth.uid() = user_id);
create policy "admins read all trust_links" on trust_links
  for select using (is_admin());

create index trust_links_user_idx on trust_links (user_id, updated_at desc);
create index trust_links_peer_idx on trust_links (user_id, peer_key);
