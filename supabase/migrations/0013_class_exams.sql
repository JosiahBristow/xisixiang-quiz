-- ============================================================
-- 习思想题库 · 班级考试（0013）
-- 在 Supabase SQL Editor 整段执行，可重复执行
-- ============================================================

-- ---------- 1. 考试与成员 ----------
create table if not exists public.class_exams (
  id uuid primary key default gen_random_uuid(),
  code text unique not null,
  host_id uuid not null references auth.users (id) on delete cascade,
  title text not null default '班级考试',
  status text not null default 'waiting'
    check (status in ('waiting', 'running', 'finished', 'cancelled')),
  paper jsonb not null,
  seed bigint not null,
  duration_seconds int not null default 1800,
  started_at timestamptz,
  ends_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists class_exams_host_idx
  on public.class_exams (host_id, created_at desc);
create index if not exists class_exams_status_idx
  on public.class_exams (status, created_at desc);

create table if not exists public.class_exam_members (
  exam_id uuid not null references public.class_exams (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  role text not null default 'member' check (role in ('host', 'member')),
  status text not null default 'joined'
    check (status in ('joined', 'running', 'submitted', 'absent')),
  answers jsonb not null default '{}'::jsonb,
  score int not null default 0,
  single_score int not null default 0,
  multi_score int not null default 0,
  correct_count int not null default 0,
  duration_seconds int not null default 0,
  joined_at timestamptz not null default now(),
  started_at timestamptz,
  submitted_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (exam_id, user_id)
);

create index if not exists class_exam_members_user_idx
  on public.class_exam_members (user_id, joined_at desc);

alter table public.class_exams enable row level security;
alter table public.class_exam_members enable row level security;

-- 只允许通过下面的 security definer RPC 访问，前后端都不直接读写表
revoke all on public.class_exams from public, anon, authenticated;
revoke all on public.class_exam_members from public, anon, authenticated;

-- ---------- 2. 内部工具 ----------
create or replace function public.class_exam_random_code()
returns text
language plpgsql
as $$
declare
  alphabet text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  result text := '';
  i int;
begin
  for i in 1..5 loop
    result := result || substr(alphabet, 1 + floor(random() * length(alphabet))::int, 1);
  end loop;
  return result;
end;
$$;

-- 到点自动结束，并把没交卷的人标记为未交卷
create or replace function public.class_exam_finalize(p_exam_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.class_exams
     set status = 'finished',
         finished_at = coalesce(finished_at, ends_at, now())
   where id = p_exam_id
     and status = 'running'
     and ends_at is not null
     and now() >= ends_at + interval '2 minutes';

  if found then
    update public.class_exam_members
       set status = 'absent',
           updated_at = now()
     where exam_id = p_exam_id
       and status in ('joined', 'running');
  end if;
end;
$$;

create or replace function public.class_exam_payload(
  p_exam public.class_exams,
  p_user uuid
)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'id', p_exam.id,
    'code', p_exam.code,
    'title', p_exam.title,
    'host_id', p_exam.host_id,
    'host_nickname', (select nickname from public.profiles where id = p_exam.host_id),
    'status', p_exam.status,
    'paper', p_exam.paper,
    'seed', p_exam.seed,
    'duration_seconds', p_exam.duration_seconds,
    'started_at', p_exam.started_at,
    'ends_at', p_exam.ends_at,
    'finished_at', p_exam.finished_at,
    'server_now', now(),
    'members', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'user_id', m.user_id,
          'nickname', p.nickname,
          'role', m.role,
          'status', m.status,
          'score', case
            when p_exam.status = 'finished' or p_exam.host_id = p_user then m.score
            else null
          end,
          'single_score', case
            when p_exam.status = 'finished' or p_exam.host_id = p_user then m.single_score
            else null
          end,
          'multi_score', case
            when p_exam.status = 'finished' or p_exam.host_id = p_user then m.multi_score
            else null
          end,
          'correct_count', case
            when p_exam.status = 'finished' or p_exam.host_id = p_user then m.correct_count
            else null
          end,
          'duration_seconds', case
            when p_exam.status = 'finished' or p_exam.host_id = p_user then m.duration_seconds
            else null
          end,
          'submitted_at', m.submitted_at,
          'is_me', m.user_id = p_user
        )
        order by m.joined_at
      )
      from public.class_exam_members m
      join public.profiles p on p.id = m.user_id
      where m.exam_id = p_exam.id
    ), '[]'::jsonb),
    'me', (
      select jsonb_build_object(
        'user_id', m.user_id,
        'nickname', p.nickname,
        'role', m.role,
        'status', m.status,
        'answers', m.answers,
        'started_at', m.started_at,
        'submitted_at', m.submitted_at,
        'score', m.score,
        'single_score', m.single_score,
        'multi_score', m.multi_score,
        'correct_count', m.correct_count,
        'duration_seconds', m.duration_seconds,
        'is_me', true
      )
      from public.class_exam_members m
      join public.profiles p on p.id = m.user_id
      where m.exam_id = p_exam.id and m.user_id = p_user
    )
  );
$$;

-- ---------- 3. 创建 / 加入 / 查询 ----------
create or replace function public.class_exam_create(
  p_title text,
  p_duration_seconds int,
  p_paper jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  me uuid := auth.uid();
  v_title text;
  v_duration int;
  v_paper jsonb := coalesce(p_paper, '{}'::jsonb);
  v_single jsonb := v_paper -> 'single';
  v_multi jsonb := v_paper -> 'multi';
  v_seed bigint;
  v_code text;
  v_exam public.class_exams;
begin
  if me is null then
    raise exception '请先登录';
  end if;
  if v_single is null or jsonb_typeof(v_single) <> 'array'
     or v_multi is null or jsonb_typeof(v_multi) <> 'array' then
    raise exception '试卷格式不正确';
  end if;
  if jsonb_array_length(v_single) <> 20 or jsonb_array_length(v_multi) <> 10 then
    raise exception '班级考试必须使用 20 道单选 + 10 道多选的标准卷';
  end if;

  v_title := coalesce(nullif(left(trim(coalesce(p_title, '')), 40), ''), '班级考试');
  v_duration := least(greatest(coalesce(p_duration_seconds, 1800), 300), 14400);
  v_seed := floor(random() * 2000000000)::bigint;

  loop
    v_code := class_exam_random_code();
    begin
      insert into public.class_exams (code, host_id, title, paper, seed, duration_seconds)
      values (v_code, me, v_title, v_paper, v_seed, v_duration)
      returning * into v_exam;
      exit;
    exception when unique_violation then
      -- 撞码，重试
    end;
  end loop;

  insert into public.class_exam_members (exam_id, user_id, role, status)
  values (v_exam.id, me, 'host', 'joined')
  on conflict (exam_id, user_id) do nothing;

  return class_exam_payload(v_exam, me);
end;
$$;

create or replace function public.class_exam_join(p_code text)
returns jsonb
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  me uuid := auth.uid();
  v_exam public.class_exams;
  v_member public.class_exam_members;
begin
  if me is null then
    raise exception '请先登录';
  end if;

  select * into v_exam
    from public.class_exams
   where code = upper(trim(coalesce(p_code, '')))
   for update;
  if not found then
    raise exception '班级码不存在';
  end if;

  perform class_exam_finalize(v_exam.id);
  select * into v_exam from public.class_exams where id = v_exam.id;

  select * into v_member
    from public.class_exam_members
   where exam_id = v_exam.id and user_id = me;
  if found then
    return class_exam_payload(v_exam, me);
  end if;

  if v_exam.status = 'cancelled' then
    raise exception '考试已取消';
  end if;
  if v_exam.status <> 'waiting' then
    raise exception '考试已开始，无法加入';
  end if;

  insert into public.class_exam_members (exam_id, user_id, role, status)
  values (v_exam.id, me, 'member', 'joined')
  on conflict (exam_id, user_id) do nothing;

  return class_exam_payload(v_exam, me);
end;
$$;

create or replace function public.class_exam_get(p_code text)
returns jsonb
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  me uuid := auth.uid();
  v_exam public.class_exams;
begin
  if me is null then
    raise exception '请先登录';
  end if;

  select * into v_exam
    from public.class_exams
   where code = upper(trim(coalesce(p_code, '')));
  if not found then
    raise exception '班级码不存在';
  end if;

  perform class_exam_finalize(v_exam.id);
  select * into v_exam from public.class_exams where id = v_exam.id;

  if not exists (
    select 1 from public.class_exam_members
    where exam_id = v_exam.id and user_id = me
  ) then
    raise exception '你不是本场考试的成员';
  end if;

  return class_exam_payload(v_exam, me);
end;
$$;

-- ---------- 4. 开始 / 保存答案 / 交卷 ----------
create or replace function public.class_exam_start(p_code text)
returns jsonb
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  me uuid := auth.uid();
  v_exam public.class_exams;
begin
  if me is null then
    raise exception '请先登录';
  end if;

  select * into v_exam
    from public.class_exams
   where code = upper(trim(coalesce(p_code, '')))
   for update;
  if not found then
    raise exception '班级码不存在';
  end if;
  if v_exam.host_id <> me then
    raise exception '只有主持人可以开始考试';
  end if;
  if v_exam.status = 'cancelled' then
    raise exception '考试已取消';
  end if;

  if v_exam.status = 'waiting' then
    update public.class_exams
       set status = 'running',
           started_at = now(),
           ends_at = now() + make_interval(secs => v_exam.duration_seconds)
     where id = v_exam.id
     returning * into v_exam;

    update public.class_exam_members
       set status = 'running',
           started_at = coalesce(started_at, now()),
           updated_at = now()
     where exam_id = v_exam.id and status = 'joined';
  end if;

  return class_exam_payload(v_exam, me);
end;
$$;

create or replace function public.class_exam_save_answers(
  p_code text,
  p_answers jsonb
)
returns void
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  me uuid := auth.uid();
  v_exam public.class_exams;
begin
  if me is null then
    raise exception '请先登录';
  end if;

  select * into v_exam
    from public.class_exams
   where code = upper(trim(coalesce(p_code, '')));
  if not found then
    raise exception '班级码不存在';
  end if;
  if v_exam.status <> 'running' then
    raise exception '考试尚未开始或已经结束';
  end if;
  if v_exam.ends_at is not null and now() > v_exam.ends_at + interval '2 minutes' then
    raise exception '考试已结束';
  end if;

  update public.class_exam_members
     set answers = coalesce(p_answers, '{}'::jsonb),
         started_at = coalesce(started_at, now()),
         updated_at = now()
   where exam_id = v_exam.id
     and user_id = me
     and status = 'running';

  if not found then
    raise exception '当前状态不能保存答案';
  end if;
end;
$$;

create or replace function public.class_exam_submit(
  p_code text,
  p_answers jsonb,
  p_score int,
  p_single_score int,
  p_multi_score int,
  p_correct_count int
)
returns jsonb
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  me uuid := auth.uid();
  v_exam public.class_exams;
  v_member public.class_exam_members;
  v_duration int;
begin
  if me is null then
    raise exception '请先登录';
  end if;
  if coalesce(p_score, 0) < 0 or coalesce(p_score, 0) > 40
     or coalesce(p_single_score, 0) < 0 or coalesce(p_single_score, 0) > 20
     or coalesce(p_multi_score, 0) < 0 or coalesce(p_multi_score, 0) > 20
     or coalesce(p_correct_count, 0) < 0 or coalesce(p_correct_count, 0) > 30 then
    raise exception '成绩数据不正确';
  end if;

  select * into v_exam
    from public.class_exams
   where code = upper(trim(coalesce(p_code, '')))
   for update;
  if not found then
    raise exception '班级码不存在';
  end if;

  select * into v_member
    from public.class_exam_members
   where exam_id = v_exam.id and user_id = me;
  if not found then
    raise exception '你不是本场考试的成员';
  end if;
  if v_member.status = 'submitted' then
    return class_exam_payload(v_exam, me);
  end if;
  if v_exam.status <> 'running' then
    raise exception '考试已结束';
  end if;
  if v_exam.ends_at is not null and now() > v_exam.ends_at + interval '2 minutes' then
    raise exception '考试已结束';
  end if;

  v_duration := greatest(
    0,
    extract(epoch from (
      now() - coalesce(v_member.started_at, v_exam.started_at, now())
    ))::int
  );

  update public.class_exam_members
     set status = 'submitted',
         answers = coalesce(p_answers, '{}'::jsonb),
         score = coalesce(p_score, 0),
         single_score = coalesce(p_single_score, 0),
         multi_score = coalesce(p_multi_score, 0),
         correct_count = coalesce(p_correct_count, 0),
         duration_seconds = v_duration,
         submitted_at = now(),
         updated_at = now()
   where exam_id = v_exam.id and user_id = me;

  return class_exam_payload(v_exam, me);
end;
$$;

-- ---------- 5. 结束 / 排名 ----------
create or replace function public.class_exam_finish(p_code text)
returns jsonb
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  me uuid := auth.uid();
  v_exam public.class_exams;
begin
  if me is null then
    raise exception '请先登录';
  end if;

  select * into v_exam
    from public.class_exams
   where code = upper(trim(coalesce(p_code, '')))
   for update;
  if not found then
    raise exception '班级码不存在';
  end if;
  if v_exam.host_id <> me then
    raise exception '只有主持人可以结束考试';
  end if;

  if v_exam.status <> 'finished' then
    update public.class_exams
       set status = 'finished',
           finished_at = now()
     where id = v_exam.id
     returning * into v_exam;

    update public.class_exam_members
       set status = 'absent',
           updated_at = now()
     where exam_id = v_exam.id
       and status in ('joined', 'running');
  end if;

  return class_exam_payload(v_exam, me);
end;
$$;

create or replace function public.class_exam_cancel(p_code text)
returns jsonb
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  me uuid := auth.uid();
  v_exam public.class_exams;
begin
  if me is null then
    raise exception '请先登录';
  end if;

  select * into v_exam
    from public.class_exams
   where code = upper(trim(coalesce(p_code, '')))
   for update;
  if not found then
    raise exception '班级码不存在';
  end if;
  if v_exam.host_id <> me then
    raise exception '只有主持人可以取消考试';
  end if;
  if v_exam.status = 'running' then
    raise exception '考试已开始，请使用结束考试';
  end if;

  if v_exam.status = 'waiting' then
    update public.class_exams
       set status = 'cancelled',
           finished_at = now()
     where id = v_exam.id
     returning * into v_exam;
  end if;

  return class_exam_payload(v_exam, me);
end;
$$;

-- 成员在等待室主动退出时移出名单；开始后离开只保留本地退出，成绩仍可恢复
create or replace function public.class_exam_leave(p_code text)
returns void
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  me uuid := auth.uid();
  v_exam public.class_exams;
begin
  if me is null then
    raise exception '请先登录';
  end if;

  select * into v_exam
    from public.class_exams
   where code = upper(trim(coalesce(p_code, '')));
  if not found then
    return;
  end if;
  if v_exam.host_id = me or v_exam.status <> 'waiting' then
    return;
  end if;

  delete from public.class_exam_members
   where exam_id = v_exam.id
     and user_id = me
     and status = 'joined';
end;
$$;

create or replace function public.class_exam_results(p_code text)
returns table (
  rank bigint,
  user_id uuid,
  nickname text,
  score int,
  single_score int,
  multi_score int,
  correct_count int,
  duration_seconds int,
  submitted_at timestamptz,
  status text,
  is_me boolean
)
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  me uuid := auth.uid();
  v_exam public.class_exams;
  v_is_host boolean;
begin
  if me is null then
    raise exception '请先登录';
  end if;

  select * into v_exam
    from public.class_exams
   where code = upper(trim(coalesce(p_code, '')));
  if not found then
    raise exception '班级码不存在';
  end if;

  perform class_exam_finalize(v_exam.id);
  select * into v_exam from public.class_exams where id = v_exam.id;

  v_is_host := v_exam.host_id = me;
  if not v_is_host then
    if not exists (
      select 1 from public.class_exam_members
      where exam_id = v_exam.id and user_id = me
    ) then
      raise exception '你不是本场考试的成员';
    end if;
    if v_exam.status <> 'finished' then
      raise exception '考试结束后才能查看排名';
    end if;
  end if;

  return query
  with ranked as (
    select
      rank() over (
        order by
          case when m.status = 'submitted' then 0 else 1 end,
          case when m.status = 'submitted' then m.score else 0 end desc,
          m.correct_count desc,
          m.duration_seconds asc,
          m.submitted_at asc nulls last,
          p.nickname asc
      ) as rk,
      m.user_id,
      p.nickname,
      case when m.status = 'submitted' then m.score else 0 end as final_score,
      case when m.status = 'submitted' then m.single_score else 0 end as final_single,
      case when m.status = 'submitted' then m.multi_score else 0 end as final_multi,
      case when m.status = 'submitted' then m.correct_count else 0 end as final_correct,
      case when m.status = 'submitted' then m.duration_seconds else 0 end as final_duration,
      m.submitted_at,
      m.status
    from public.class_exam_members m
    join public.profiles p on p.id = m.user_id
    where m.exam_id = v_exam.id
      and not (m.user_id = v_exam.host_id and m.status <> 'submitted')
  )
  select
    r.rk,
    r.user_id,
    r.nickname,
    r.final_score,
    r.final_single,
    r.final_multi,
    r.final_correct,
    r.final_duration,
    r.submitted_at,
    r.status,
    r.user_id = me
  from ranked r
  order by r.rk, r.nickname;
end;
$$;

-- ---------- 6. 授权 ----------
-- 内部函数不对客户端开放
revoke execute on function public.class_exam_random_code() from public, anon, authenticated;
revoke execute on function public.class_exam_finalize(uuid) from public, anon, authenticated;
revoke execute on function public.class_exam_payload(public.class_exams, uuid) from public, anon, authenticated;

grant execute on function public.class_exam_create(text, int, jsonb) to authenticated;
grant execute on function public.class_exam_join(text) to authenticated;
grant execute on function public.class_exam_get(text) to authenticated;
grant execute on function public.class_exam_start(text) to authenticated;
grant execute on function public.class_exam_save_answers(text, jsonb) to authenticated;
grant execute on function public.class_exam_submit(text, jsonb, int, int, int, int) to authenticated;
grant execute on function public.class_exam_finish(text) to authenticated;
grant execute on function public.class_exam_cancel(text) to authenticated;
grant execute on function public.class_exam_leave(text) to authenticated;
grant execute on function public.class_exam_results(text) to authenticated;
