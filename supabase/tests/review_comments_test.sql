-- pgTAP tests of the review comment tables: what they refuse, who can reach them, and which
-- threads the worker is given. Run: pnpm test:db

begin;
create extension if not exists pgtap with schema extensions;
select plan(35);
-- Comments that a developer has made are back after the rollback below.
truncate public.review_comments;

-- Thread 1 is the only thread. now() stands still inside this transaction, so each comment states
-- its minute, from an hour ago.
create function pg_temp.id(n int) returns uuid language sql as
  $$select ('00000000-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid$$;
-- A person writes a comment: a reply, or the start of a thread when p_parent is null.
create function pg_temp.comment(p_id int, p_parent int, p_minute int)
returns void language sql as $$
  insert into public.review_comments
    (id, parent_id, parse_environment, book_id, page_id, body, author_name, author_email,
     author_id, author_is_bot, created_at)
  select pg_temp.id(p_id), pg_temp.id(p_parent),
         case when p_parent is null then 'dev' end,
         case when p_parent is null then 'book1' end,
         case when p_parent is null then 'page-a' end,
         'text', 'someone', 'someone@example.com', 'someone', false,
         now() - interval '1 hour' + make_interval(mins => p_minute);
$$;
create function pg_temp.awaiting() returns bigint language sql as
  'select count(*) from public.review_threads_awaiting_reply';
create function pg_temp.worker() returns text language sql as
  'select public.active_claim_by(t) from public.review_comments t where id = pg_temp.id(1)';
-- The ids of the claims that workers get, by worker.
create temp table claims (worker text, id uuid);
grant all on claims to service_role;
create function pg_temp.claim(p_worker text) returns boolean language sql as $$
  insert into claims values (p_worker, public.claim_review_thread(pg_temp.id(1), p_worker))
  returning id is not null;
$$;
create function pg_temp.answer(p_worker text) returns boolean language sql as $$
  select public.answer_review_thread(id, 'Fixed') from claims where worker = p_worker;
$$;
-- Move the current claim to this minute.
create function pg_temp.claimed_at(p_minute int) returns void language sql as $$
  update public.review_comments
  set claimed_at = now() - interval '1 hour' + make_interval(mins => p_minute)
  where id = pg_temp.id(1);
$$;

set local role service_role;

-- The worker's list and claims ------------------------------------------------
select lives_ok('select pg_temp.comment(1, null, 0)', 'a person starts a thread');
select is(pg_temp.awaiting(), 1::bigint, 'the worker is given the new thread');
select is(pg_temp.claim('A'), true, 'a worker claims it');
select is(pg_temp.awaiting(), 0::bigint, 'a claimed thread leaves the list');
select is(pg_temp.worker(), 'A', 'a claimed thread says who has it');
select is(pg_temp.claim('B'), false, 'a second worker cannot claim it');
select is(pg_temp.answer('A'), true, 'the worker answers');
select results_eq(
  'select body, author_name, author_is_bot from public.review_comments where parent_id = pg_temp.id(1)',
  $$values ('Fixed', 'A', true)$$, 'its answer is a reply from a bot');
select is(pg_temp.awaiting(), 0::bigint, 'an answered thread is not on the list');
select is(pg_temp.worker(), null, 'and nobody is at work on it');
select is(pg_temp.claim('B'), false, 'a worker with an old list cannot claim it');
select is(pg_temp.answer('A'), false, 'a claim is good for one answer');

select pg_temp.comment(2, 1, 70);
select is(pg_temp.awaiting(), 1::bigint, 'the thread returns when a person replies');
select is(pg_temp.claim('C'), true, 'and a worker can claim it again');
select pg_temp.claimed_at(75);
select pg_temp.comment(3, 1, 80);
select is(pg_temp.answer('C'), true, 'a worker answers without having seen a new comment');
select is(pg_temp.awaiting(), 1::bigint, 'the comment that it did not see is still work');

select pg_temp.claim('D');
select pg_temp.claimed_at(-61);
select is(pg_temp.worker(), null, 'a claim lapses after two hours');
select is(pg_temp.awaiting(), 1::bigint, 'and the thread is work again');
select is(pg_temp.claim('E'), true, 'so another worker can take over');
select is(pg_temp.answer('D'), false, 'the answer of a worker that was replaced is refused');
select is(pg_temp.worker(), 'E', 'and leaves the new worker''s claim alone');

update public.review_comments set resolved_by_name = 'E', resolved_at = now()
  where parent_id is null;
select is(pg_temp.worker(), null, 'nobody is at work on a resolved thread');
update public.review_comments
  set resolved_by_name = null, resolved_at = null, claim_id = null, claimed_by_name = null, claimed_at = null
  where parent_id is null;
select is(pg_temp.awaiting(), 1::bigint, 'a reopened thread that is unanswered is work');

-- What the table refuses ------------------------------------------------------
select throws_ok('select pg_temp.comment(4, 2, 90)', '23514', null, 'a reply cannot have replies');
select throws_ok($$update public.review_comments set resolved_by_name = 'x', resolved_at = now()
  where parent_id is not null$$, '23514', null, 'a reply cannot be resolved');
select throws_ok($$update public.review_comments set resolved_at = now() where parent_id is null$$,
  '23514', null, 'resolving must say who did it');
select throws_ok($$update public.review_comments set page_id = null where parent_id is null$$,
  '23514', null, 'a thread must name its page');
select throws_ok($$update public.review_comments set author_id = null$$,
  '23514', null, 'a person''s comment must say whose it is');
select throws_ok($$update public.review_comments set body = '  '$$,
  '23514', null, 'a comment cannot be blank');
select throws_ok($$update public.review_comments set screenshot = '\x3c68746d6c3e'$$,
  '23514', null, 'a screenshot must be a JPEG');
select throws_ok($$update public.review_comments
  set screenshot = '\xffd8ff'::bytea || decode(repeat('00', 2 * 1024 * 1024), 'hex')$$,
  '23514', null, 'a screenshot cannot be too large');
select throws_ok($$delete from public.review_comments where parent_id is null$$,
  '23503', null, 'a thread that has replies cannot be deleted');

-- Who can reach it ------------------------------------------------------------
reset role;
select is_empty($$
  select r, t from unnest(array['anon', 'authenticated']) r,
    unnest(array['review_comments', 'review_threads_awaiting_reply']) t,
    unnest(array['select', 'insert', 'update', 'delete']) p
  where has_table_privilege(r, 'public.' || t, p)
$$, 'only the service role can use the table and the worker''s list');
select is_empty($$
  select r, f from unnest(array['anon', 'authenticated']) r, unnest(array[
    'claim_review_thread(uuid, text)', 'answer_review_thread(uuid, text)',
    'awaits_reply(uuid, timestamptz, timestamptz, timestamptz)',
    'active_claim_by(public.review_comments)', 'claim_is_active(timestamptz)']) f
  where has_function_privilege(r, 'public.' || f, 'execute')
$$, 'only the service role can claim and answer');
select is((select relrowsecurity from pg_class where oid = 'public.review_comments'::regclass), true,
  'row-level security is on');

select * from finish();
rollback;
