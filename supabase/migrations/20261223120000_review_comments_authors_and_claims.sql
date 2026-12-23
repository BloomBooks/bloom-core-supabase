-- Who wrote a comment is decided by their account, because people can change their email address.
alter table public.review_comments add column author_id text;
alter table public.review_comments
  add constraint person_has_an_id check (author_is_bot or author_id is not null);

comment on column public.review_comments.author_id is
  'The objectId in Parse of the person who wrote the comment. Null for a bot.';
comment on column public.review_comments.author_email is
  'How to reach the person. Not for deciding who wrote the comment: see author_id.';

-- The worker that is at work on the thread now, or null. The API gives it as a column of the
-- thread.
create function public.active_claim_by(thread public.review_comments)
returns text
language sql
stable
set search_path = ''
as $$
  select case
    when thread.resolved_at is null
      and public.review_claim_is_active(thread.id, thread.claimed_at)
    then thread.claimed_by_name
  end;
$$;

-- Whether the thread is work for a worker: it is unresolved, no worker is on it, and a person has
-- written something that no bot has answered. A worker answers what it read when it claimed the
-- thread, so a comment that a person added between the claim and the reply is still unanswered.
-- A bot that replies without claiming the thread first is taken to have read all of it, unless an
-- earlier claim is on record; so claim a thread every time.
create function public.awaits_reply(thread public.review_comments)
returns boolean
language sql
stable
set search_path = ''
as $$
  select thread.parent_id is null
    and thread.resolved_at is null
    and not public.review_claim_is_active(thread.id, thread.claimed_at)
    and coalesce(
      by_person > case
        when by_bot is null then '-infinity'
        when thread.claimed_at <= by_bot then thread.claimed_at
        else by_bot
      end,
      false
    )
  from (
    select
      max(c.created_at) filter (where not c.author_is_bot) as by_person,
      max(c.created_at) filter (where c.author_is_bot) as by_bot
    from public.review_comments c
    where c.id = thread.id or c.parent_id = thread.id
  ) latest;
$$;

-- The worker's to-do list.
create or replace view public.review_threads_awaiting_reply
with (security_invoker = true) as
select
  t.id, t.parse_environment, t.book_id, t.page_id, t.page_number, t.book_uploaded_at,
  t.page_html, t.page_html_sha256, t.language_tag, t.player_size, t.player_version,
  t.body, t.has_screenshot, t.author_name, t.author_email, t.created_at,
  (
    select max(c.created_at) from public.review_comments c
    where c.id = t.id or c.parent_id = t.id
  ) as last_comment_at
from public.review_comments t
where t.parent_id is null and t.resolved_at is null and public.awaits_reply(t);

-- Takes a thread for a worker. Returns false when the thread is no longer work for one, which can
-- have happened since the worker read the list. When two workers ask at once, the second waits for
-- the first's change and then sees its claim.
create or replace function public.claim_review_thread(thread_id uuid, worker_name text)
returns boolean
language plpgsql
set search_path = ''
as $$
begin
  update public.review_comments t
  set claimed_by_name = worker_name, claimed_at = clock_timestamp()
  where t.id = thread_id and public.awaits_reply(t);
  return found;
end;
$$;

revoke all on function public.active_claim_by(public.review_comments),
  public.awaits_reply(public.review_comments) from public, anon, authenticated;
grant execute on function public.active_claim_by(public.review_comments),
  public.awaits_reply(public.review_comments) to service_role;
