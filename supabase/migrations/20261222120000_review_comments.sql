-- Comments that people make on the pages of a book while reading it on Bloom Library.
--
-- A review_comments row with no parent_id starts a thread about one page. A row with a parent_id is
-- a reply in that thread; replies have no replies of their own. Only the row that starts a thread
-- can be resolved.
--
-- Only the service role can use these tables. Who may comment depends on the book and the user
-- records, which are in Parse, so people come through the reviewComments function, which asks Parse.
-- An automated worker that changes books in answer to comments uses the service role directly: it
-- finds its work in review_threads_awaiting_reply, takes a thread with claim_review_thread, and
-- answers by adding a reply. It may also resolve threads.

create table public.review_comments (
  id uuid primary key default gen_random_uuid(),
  -- Restrict: deleting a thread's first comment must not delete what others replied.
  parent_id uuid references public.review_comments (id) on delete restrict,

  -- What the thread is about, and what the person was looking at. Null in a reply.
  parse_environment text check (parse_environment in ('prod', 'dev', 'unit-test')),
  book_id text,
  page_id text,
  page_number text,
  book_uploaded_at timestamptz,
  page_html text check (length(page_html) <= 1024 * 1024),
  page_html_sha256 text check (page_html_sha256 ~ '^[0-9a-f]{64}$'),
  language_tag text check (length(language_tag) <= 100),
  player_size text check (length(player_size) <= 20),
  player_version text check (length(player_version) <= 100),

  body text not null check (btrim(body) <> '' and length(body) <= 5000),
  -- Up to 2 MB, so select it only when it is wanted; has_screenshot says whether there is one.
  screenshot bytea check (
    length(screenshot) <= 2 * 1024 * 1024 and substring(screenshot from 1 for 3) = '\xffd8ff'
  ),
  has_screenshot boolean not null generated always as (screenshot is not null) stored,
  author_name text not null check (btrim(author_name) <> ''),
  author_email text,
  -- No default: a bot that forgot to say so would be given its own replies to answer.
  author_is_bot boolean not null,
  created_at timestamptz not null default now(),
  edited_at timestamptz,

  -- The worker that took the thread, and when. See review_claim_is_active.
  claimed_by_name text,
  claimed_at timestamptz,

  -- Both null while the thread is unresolved.
  resolved_by_name text,
  resolved_at timestamptz,

  constraint thread_names_its_page_and_reply_does_not check (
    case
      when parent_id is null then num_nonnulls(parse_environment, book_id, page_id) = 3
      else num_nonnulls(
        parse_environment, book_id, page_id, page_number, book_uploaded_at, page_html,
        page_html_sha256, language_tag, player_size, player_version
      ) = 0
    end
  ),
  constraint page_html_comes_with_its_hash check ((page_html is null) = (page_html_sha256 is null)),
  constraint only_a_thread_is_resolved_or_claimed check (
    parent_id is null or num_nonnulls(resolved_at, claimed_at) = 0
  ),
  constraint resolved_says_who_and_when check ((resolved_by_name is null) = (resolved_at is null)),
  constraint claimed_says_who_and_when check ((claimed_by_name is null) = (claimed_at is null)),
  constraint person_has_an_email check (author_is_bot or author_email is not null)
);

comment on column public.review_comments.parse_environment is
  'Which Parse server book_id belongs to: prod is bloomlibrary.org, dev is dev.bloomlibrary.org.';
comment on column public.review_comments.book_id is
  'The book''s objectId in Parse. It stays the same when the book is uploaded again.';
comment on column public.review_comments.page_id is
  'The id attribute of the .bloom-page element, which stays with the page when pages are reordered.';
comment on column public.review_comments.page_number is
  'The page number that the person saw. Null for a page that has none, such as a cover.';
comment on column public.review_comments.book_uploaded_at is
  'When the book had last been uploaded (lastUploaded in Parse) at the time of the comment.';
comment on column public.review_comments.page_html is
  'The page''s .bloom-page element in the published book (bloomdigital/index.htm) at the time of the comment. If the page now differs, someone may have acted on the comment already.';
comment on column public.review_comments.page_html_sha256 is
  'The SHA-256 of page_html, by which Bloom Library tells whether the page has changed since.';
comment on column public.review_comments.language_tag is
  'The language that the player was showing.';
comment on column public.review_comments.player_size is
  'The size of the player in CSS pixels, such as 900x620.';
comment on column public.review_comments.screenshot is
  'A JPEG of the page with the person''s highlighting drawn on it.';

create index review_comments_threads_of_book on public.review_comments (book_id)
  where parent_id is null;
create index review_comments_replies on public.review_comments (parent_id, created_at);

create function public.check_review_reply_parent()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if exists (
    select 1 from public.review_comments p
    where p.id = new.parent_id and p.parent_id is not null
  ) then
    raise exception 'A reply must belong to the comment that started the thread'
      using errcode = '23514';
  end if;
  return new;
end;
$$;

create trigger check_review_reply_parent
  before insert or update of parent_id on public.review_comments
  for each row when (new.parent_id is not null)
  execute function public.check_review_reply_parent();

-- Whether a worker is at work on a thread. A claim ends when a bot replies after it, and lapses
-- after two hours, so that a worker that died does not keep the thread for ever.
create function public.review_claim_is_active(p_thread_id uuid, p_claimed_at timestamptz)
returns boolean
language sql
stable
set search_path = ''
as $$
  select coalesce(p_claimed_at > now() - interval '2 hours', false) and not exists (
    select 1 from public.review_comments c
    where c.parent_id = p_thread_id and c.author_is_bot and c.created_at >= p_claimed_at
  );
$$;

-- The worker's to-do list: unresolved threads whose latest comment is from a person, and which no
-- worker has claimed. A thread leaves the list when a bot replies, and returns when a person
-- replies again.
create view public.review_threads_awaiting_reply
with (security_invoker = true) as
select
  t.id, t.parse_environment, t.book_id, t.page_id, t.page_number, t.book_uploaded_at,
  t.page_html, t.page_html_sha256, t.language_tag, t.player_size, t.player_version,
  t.body, t.has_screenshot, t.author_name, t.author_email, t.created_at,
  latest.created_at as last_comment_at
from public.review_comments t
cross join lateral (
  select c.author_is_bot, c.created_at
  from public.review_comments c
  where c.id = t.id or c.parent_id = t.id
  order by c.created_at desc, (c.id = t.id)
  limit 1
) latest
where t.parent_id is null
  and t.resolved_at is null
  and not latest.author_is_bot
  and not public.review_claim_is_active(t.id, t.claimed_at);

-- Takes a thread for a worker. Returns false when another worker has it or it is resolved. When
-- two workers ask at once, the second waits for the first's change and then sees its claim.
create function public.claim_review_thread(thread_id uuid, worker_name text)
returns boolean
language plpgsql
set search_path = ''
as $$
begin
  update public.review_comments t
  set claimed_by_name = worker_name, claimed_at = clock_timestamp()
  where t.id = thread_id
    and t.parent_id is null
    and t.resolved_at is null
    and not public.review_claim_is_active(t.id, t.claimed_at);
  return found;
end;
$$;

-- Supabase grants everything on new tables and functions in public to anon and authenticated.
alter table public.review_comments enable row level security;
revoke all on public.review_comments, public.review_threads_awaiting_reply from anon, authenticated;
revoke all on function public.review_claim_is_active(uuid, timestamptz),
  public.claim_review_thread(uuid, text) from public, anon, authenticated;
grant all on public.review_comments to service_role;
grant select on public.review_threads_awaiting_reply to service_role;
grant execute on function public.review_claim_is_active(uuid, timestamptz),
  public.claim_review_thread(uuid, text) to service_role;
