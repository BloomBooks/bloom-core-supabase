-- pgTAP tests of the review comment tables: what they refuse, who can reach them, and which
-- threads the worker is given. Run: pnpm test:db

begin;
create extension if not exists pgtap with schema extensions;
select plan(27);

-- now() stands still inside this transaction, so each comment states its minute, from an hour ago.
create function pg_temp.comment(p_id int, p_parent int, p_is_bot boolean, p_minute int)
returns void language sql as $$
  insert into public.review_comments
    (id, parent_id, parse_environment, book_id, page_id, body, author_name, author_email,
     author_is_bot, created_at)
  select ('00000000-0000-0000-0000-' || lpad(p_id::text, 12, '0'))::uuid,
         ('00000000-0000-0000-0000-' || lpad(p_parent::text, 12, '0'))::uuid,
         case when p_parent is null then 'dev' end,
         case when p_parent is null then 'book1' end,
         case when p_parent is null then 'page-a' end,
         'text', 'someone', case when not p_is_bot then 'someone@example.com' end,
         p_is_bot, now() - interval '1 hour' + make_interval(mins => p_minute);
$$;
create function pg_temp.awaiting() returns bigint language sql as
  'select count(*) from public.review_threads_awaiting_reply';

set local role service_role;
select lives_ok('select pg_temp.comment(1, null, false, 0)', 'a person starts a thread');
select is(pg_temp.awaiting(), 1::bigint, 'the worker is given the new thread');
select lives_ok('select pg_temp.comment(2, 1, true, 1)', 'a bot replies');
select is(pg_temp.awaiting(), 0::bigint, 'a thread that a bot answered leaves the list');
select pg_temp.comment(3, 1, false, 2);
select is(pg_temp.awaiting(), 1::bigint, 'the thread returns when a person replies again');
update public.review_comments set resolved_by_name = 'Book worker', resolved_at = now()
  where parent_id is null;
select is(pg_temp.awaiting(), 0::bigint, 'a resolved thread is not work');
update public.review_comments set resolved_by_name = null, resolved_at = null
  where parent_id is null;
select is(pg_temp.awaiting(), 1::bigint, 'a reopened thread is work again');

select throws_ok('select pg_temp.comment(4, 2, false, 3)', '23514', null, 'a reply cannot have replies');
select throws_ok($$update public.review_comments set resolved_by_name = 'x', resolved_at = now()
  where parent_id is not null$$, '23514', null, 'a reply cannot be resolved');
select throws_ok($$update public.review_comments set resolved_at = now() where parent_id is null$$,
  '23514', null, 'resolving must say who did it');
select throws_ok($$update public.review_comments set page_id = null where parent_id is null$$,
  '23514', null, 'a thread must name its page');
select throws_ok($$update public.review_comments set body = '  '$$,
  '23514', null, 'a comment cannot be blank');

-- Claims. A claim is made now, so it is later than every comment above it.
select is(public.claim_review_thread('00000000-0000-0000-0000-000000000001', 'Worker A'), true,
  'a worker claims a thread');
select is(pg_temp.awaiting(), 0::bigint, 'a claimed thread leaves the list');
select is(public.claim_review_thread('00000000-0000-0000-0000-000000000001', 'Worker B'), false,
  'a second worker cannot claim it');
update public.review_comments set claimed_at = now() - interval '3 hours' where parent_id is null;
delete from public.review_comments where author_is_bot;
select is(pg_temp.awaiting(), 1::bigint, 'an old claim lapses');
select is(public.claim_review_thread('00000000-0000-0000-0000-000000000001', 'Worker B'), true,
  'and another worker can then claim the thread');
select pg_temp.comment(5, 1, true, 70);
select pg_temp.comment(6, 1, false, 71);
select is(pg_temp.awaiting(), 1::bigint, 'the bot''s reply ends its claim');

-- Screenshots and deleting
update public.review_comments set screenshot = '\xffd8ff00' where parent_id is null;
select is(has_screenshot, true, 'the worker is told that the thread has a screenshot')
  from public.review_threads_awaiting_reply;
select throws_ok($$update public.review_comments set screenshot = '\x3c68746d6c3e'$$,
  '23514', null, 'a screenshot must be a JPEG');
select throws_ok($$update public.review_comments
  set screenshot = '\xffd8ff'::bytea || decode(repeat('00', 2 * 1024 * 1024), 'hex')$$,
  '23514', null, 'a screenshot cannot be too large');
select throws_ok($$delete from public.review_comments where parent_id is null$$,
  '23503', null, 'a thread that has replies cannot be deleted');

set local role anon;
select throws_ok(
  $$select public.claim_review_thread('00000000-0000-0000-0000-000000000001', 'x')$$,
  '42501', null, 'anon cannot claim a thread');
select throws_ok('select 1 from public.review_comments', '42501', null, 'anon cannot read the table');
select throws_ok('select 1 from public.review_threads_awaiting_reply', '42501', null,
  'anon cannot read the worker''s list');
set local role authenticated;
select throws_ok('select 1 from public.review_comments', '42501', null,
  'a Supabase sign-in cannot read the table');
select throws_ok(
  $$select public.claim_review_thread('00000000-0000-0000-0000-000000000001', 'x')$$,
  '42501', null, 'a Supabase sign-in cannot claim a thread');

reset role;
select * from finish();
rollback;
