-- ============================================================
-- 习思想题库 · 账号多设备同步（0016）
-- 在 Supabase SQL Editor 整段执行，可重复执行
-- 需要先执行 0010_favorites.sql 和 0013_class_exams.sql
-- ============================================================

-- ---------- 1. 收藏夹支持删除墓碑与更新时间 ----------
alter table public.favorites add column if not exists updated_at timestamptz;
alter table public.favorites add column if not exists deleted boolean;

update public.favorites
   set updated_at = coalesce(updated_at, created_at, now()),
       deleted = coalesce(deleted, false);

alter table public.favorites alter column updated_at set default now();
alter table public.favorites alter column updated_at set not null;
alter table public.favorites alter column deleted set default false;
alter table public.favorites alter column deleted set not null;

create index if not exists favorites_user_updated_idx
  on public.favorites (user_id, updated_at desc);

drop policy if exists "favorites update own" on public.favorites;
create policy "favorites update own" on public.favorites
  for update using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

grant select, insert, update, delete on public.favorites to authenticated;

-- ---------- 2. 用户设置同步 ----------
create table if not exists public.user_settings (
  user_id uuid primary key references auth.users (id) on delete cascade,
  settings jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.user_settings enable row level security;

drop policy if exists "user settings read own" on public.user_settings;
create policy "user settings read own" on public.user_settings
  for select using (auth.uid() = user_id);

drop policy if exists "user settings insert own" on public.user_settings;
create policy "user settings insert own" on public.user_settings
  for insert with check (auth.uid() = user_id);

drop policy if exists "user settings update own" on public.user_settings;
create policy "user settings update own" on public.user_settings
  for update using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

revoke all on public.user_settings from anon, authenticated;
grant select, insert, update on public.user_settings to authenticated;

-- ---------- 3. 同账号其他设备发现最近班级考试 ----------
create or replace function public.class_exam_my_recent(p_limit int default 10)
returns table (
  code text,
  title text,
  host_id uuid,
  role text,
  status text,
  member_status text,
  created_at timestamptz,
  ends_at timestamptz
)
language sql
stable
security definer
set search_path = public, auth
as $$
  select
    e.code,
    e.title,
    e.host_id,
    m.role,
    e.status,
    m.status,
    e.created_at,
    e.ends_at
  from public.class_exam_members m
  join public.class_exams e on e.id = m.exam_id
  where m.user_id = auth.uid()
    and e.created_at > now() - interval '7 days'
  order by e.created_at desc
  limit least(greatest(coalesce(p_limit, 10), 1), 20);
$$;

grant execute on function public.class_exam_my_recent(int) to authenticated;
