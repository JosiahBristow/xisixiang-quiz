-- ============================================================
-- 习思想题库 · 班级考试主持人评论（0014）
-- 在 Supabase SQL Editor 整段执行，可重复执行
-- ============================================================

create table if not exists public.class_exam_comments (
  id bigint generated always as identity primary key,
  exam_id uuid not null references public.class_exams (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  content text not null,
  created_at timestamptz not null default now()
);

create index if not exists class_exam_comments_exam_time_idx
  on public.class_exam_comments (exam_id, created_at desc);

alter table public.class_exam_comments enable row level security;
revoke all on public.class_exam_comments from public, anon, authenticated;

-- 主持人发布评论 / 提醒，只允许在考试开始前和进行中发布
create or replace function public.class_exam_comment_create(
  p_code text,
  p_content text
)
returns jsonb
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  me uuid := auth.uid();
  v_exam public.class_exams;
  v_content text;
  v_comment public.class_exam_comments;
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
  if v_exam.host_id <> me then
    raise exception '只有主持人可以发评论';
  end if;
  if v_exam.status not in ('waiting', 'running') then
    raise exception '考试已结束，不能发评论';
  end if;

  v_content := trim(coalesce(p_content, ''));
  if length(v_content) = 0 then
    raise exception '评论内容不能为空';
  end if;
  if length(v_content) > 300 then
    raise exception '评论最多 300 字';
  end if;

  insert into public.class_exam_comments (exam_id, user_id, content)
  values (v_exam.id, me, v_content)
  returning * into v_comment;

  return jsonb_build_object(
    'id', v_comment.id,
    'user_id', me,
    'nickname', (select nickname from public.profiles where id = me),
    'content', v_comment.content,
    'created_at', v_comment.created_at,
    'is_host', true
  );
end;
$$;

-- 考试成员都可以查看最近 50 条评论
create or replace function public.class_exam_comments_get(p_code text)
returns table (
  id bigint,
  user_id uuid,
  nickname text,
  content text,
  created_at timestamptz,
  is_host boolean
)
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
  if v_exam.host_id <> me and not exists (
    select 1 from public.class_exam_members
    where exam_id = v_exam.id and user_id = me
  ) then
    raise exception '你不是本场考试的成员';
  end if;

  return query
  select
    c.id,
    c.user_id,
    p.nickname,
    c.content,
    c.created_at,
    c.user_id = v_exam.host_id
  from (
    select *
    from public.class_exam_comments
    where exam_id = v_exam.id
    order by created_at desc, id desc
    limit 50
  ) c
  join public.profiles p on p.id = c.user_id
  order by c.created_at asc, c.id asc;
end;
$$;

grant execute on function public.class_exam_comment_create(text, text) to authenticated;
grant execute on function public.class_exam_comments_get(text) to authenticated;
