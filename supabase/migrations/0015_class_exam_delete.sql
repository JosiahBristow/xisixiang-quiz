-- ============================================================
-- 习思想题库 · 班级考试数据删除（0015）
-- 在 Supabase SQL Editor 整段执行，可重复执行
-- ============================================================

-- 考试结束后，由主持人决定是否删除本场考试数据。
-- 删除 class_exams 会级联删除成员成绩与主持人评论。
create or replace function public.class_exam_delete(p_code text)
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
   where code = upper(trim(coalesce(p_code, '')))
   for update;
  if not found then
    raise exception '班级码不存在';
  end if;
  if v_exam.host_id <> me then
    raise exception '只有主持人可以删除考试数据';
  end if;
  if v_exam.status not in ('finished', 'cancelled') then
    raise exception '考试尚未结束，不能删除数据';
  end if;

  delete from public.class_exams where id = v_exam.id;
end;
$$;

grant execute on function public.class_exam_delete(text) to authenticated;
