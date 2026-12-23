-- Who wrote a comment is decided by their account, because people can change their email address.
alter table public.review_comments add column author_id text;
alter table public.review_comments
  add constraint person_has_an_id check (author_is_bot or author_id is not null);

comment on column public.review_comments.author_id is
  'The objectId in Parse of the person who wrote the comment. Null for a bot.';
comment on column public.review_comments.author_email is
  'How to reach the person. Not for deciding who wrote the comment: see author_id.';

-- A worker claims a thread, reads it, and answers it with the id that the claim gave.
alter table public.review_comments
  add column claim_id uuid unique,
  add column answered_through timestamptz;
alter table public.review_comments
  add constraint claim_has_an_id check ((claim_id is null) = (claimed_at is null)),
  add constraint only_a_thread_is_answered check (parent_id is null or answered_through is null);

comment on column public.review_comments.claim_id is
  'What the worker that has claimed the thread must give to answer it. A new claim replaces it.';
comment on column public.review_comments.answered_through is
  'A worker has answered what people had written in the thread by this time: the time of its claim.';

comment on column public.review_comments.claimed_by_name is
  'The worker that claimed the thread and has not answered yet. See active_claim_by.';
comment on column public.review_comments.claimed_at is
  'When that worker claimed the thread. See claim_is_active.';
comment on table public.review_comments is
  'Comments on the pages of books. A worker must not add its replies itself: it takes a thread with claim_review_thread and replies with answer_review_thread, which records what was answered.';

-- Every change to a row checks this again. octet_length reads only the stored size, where length
-- would read and decompress the whole page. The limit is that of the reviewComments function, 1M
-- characters, at up to 4 bytes each.
alter table public.review_comments drop constraint review_comments_page_html_check;
alter table public.review_comments
  add constraint review_comments_page_html_check check (octet_length(page_html) <= 4 * 1024 * 1024);

-- A claim lapses after two hours, so that a worker that died does not keep the thread for ever.
-- This and active_claim_by set no search_path, because that would stop Postgres from inlining them.
create function public.claim_is_active(claimed_at timestamptz)
returns boolean
language sql
stable
as $$ select coalesce(claimed_at > now() - interval '2 hours', false) $$;

-- The worker that is at work on the thread now, or null. The API gives it as a column of the
-- thread.
create function public.active_claim_by(thread public.review_comments)
returns text
language sql
stable
as $$
  select case
    when thread.resolved_at is null and public.claim_is_active(thread.claimed_at)
    then thread.claimed_by_name
  end;
$$;

-- Whether a thread is work for a worker: it is unresolved, no worker is on it, and a person has
-- written something since what a worker last answered. This takes the columns that it needs, and not
-- the row, because passing a row reads all of it, with its screenshot and its page's HTML.
create function public.awaits_reply(
  thread_id uuid, resolved_at timestamptz, claimed_at timestamptz, answered_through timestamptz
)
returns boolean
language sql
stable
set search_path = ''
as $$
  select $2 is null
    and not public.claim_is_active($3)
    and exists (
      select 1 from public.review_comments c
      where (c.id = $1 or c.parent_id = $1)
        and not c.author_is_bot
        and c.created_at > coalesce($4, '-infinity')
    );
$$;

-- The worker's to-do list.
drop view public.review_threads_awaiting_reply;
create view public.review_threads_awaiting_reply
with (security_invoker = true) as
select
  t.id, t.parse_environment, t.book_id, t.page_id, t.page_number, t.book_uploaded_at,
  t.page_html, t.page_html_sha256, t.language_tag, t.player_size, t.player_version,
  t.body, t.has_screenshot, t.author_name, t.author_email, t.created_at
from public.review_comments t
where t.parent_id is null
  and public.awaits_reply(t.id, t.resolved_at, t.claimed_at, t.answered_through);

-- Takes a thread for a worker, and returns the id of the claim. Returns null when the thread is no
-- longer work for one, which can have happened since the worker read the list. When two workers
-- ask at once, the second waits for the first's change and then sees its claim.
drop function public.claim_review_thread(uuid, text);
create function public.claim_review_thread(thread_id uuid, worker_name text)
returns uuid
language sql
set search_path = ''
as $$
  update public.review_comments t
  set claim_id = gen_random_uuid(), claimed_by_name = worker_name, claimed_at = clock_timestamp()
  where t.id = thread_id
    and t.parent_id is null
    and public.awaits_reply(t.id, t.resolved_at, t.claimed_at, t.answered_through)
  returning t.claim_id;
$$;

-- Adds a worker's reply to the thread that it claimed, and ends the claim. Returns false, and adds
-- nothing, when another worker has claimed the thread since. A lapsed claim that nobody has
-- replaced still counts. What people wrote after the claim is still unanswered.
create function public.answer_review_thread(claim uuid, reply text)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  thread public.review_comments;
begin
  select * into thread from public.review_comments t where t.claim_id = claim for update;
  if not found then
    return false;
  end if;
  insert into public.review_comments (parent_id, body, author_name, author_is_bot)
  values (thread.id, reply, thread.claimed_by_name, true);
  update public.review_comments
  set answered_through = claimed_at, claim_id = null, claimed_by_name = null, claimed_at = null
  where id = thread.id;
  return true;
end;
$$;

drop function public.review_claim_is_active(uuid, timestamptz);

revoke all on public.review_threads_awaiting_reply from anon, authenticated;
grant select on public.review_threads_awaiting_reply to service_role;
revoke all on function public.claim_is_active(timestamptz),
  public.active_claim_by(public.review_comments),
  public.awaits_reply(uuid, timestamptz, timestamptz, timestamptz),
  public.claim_review_thread(uuid, text), public.answer_review_thread(uuid, text)
  from public, anon, authenticated;
grant execute on function public.claim_is_active(timestamptz),
  public.active_claim_by(public.review_comments),
  public.awaits_reply(uuid, timestamptz, timestamptz, timestamptz),
  public.claim_review_thread(uuid, text), public.answer_review_thread(uuid, text)
  to service_role;
