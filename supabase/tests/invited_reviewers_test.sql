-- pgTAP tests of invited_reviewers: what it refuses, and who can reach it. Run: pnpm test:db

begin;
create extension if not exists pgtap with schema extensions;
select plan(7);

set local role service_role;
select lives_ok($$insert into public.invited_reviewers (email, parse_environment, book_tag)
  values ('someone@example.com', 'dev', 'tag:pgtap')$$, 'someone is invited');
-- The function looks for lower case, so any other row would silently invite nobody.
select throws_ok($$insert into public.invited_reviewers (email, parse_environment, book_tag)
  values ('Someone@example.com', 'prod', 'tag:pgtap')$$, '23514', null,
  'an address must be in lower case');
select throws_ok($$insert into public.invited_reviewers (email, parse_environment, book_tag)
  values (' someone@example.com', 'prod', 'tag:pgtap')$$, '23514', null,
  'an address has no spaces around it');
select throws_ok($$insert into public.invited_reviewers (email, parse_environment, book_tag)
  values ('someone@example.com', 'staging', 'tag:pgtap')$$, '23514', null,
  'the Parse server must be one that there is');
select throws_ok($$insert into public.invited_reviewers (email, parse_environment, book_tag)
  values ('someone@example.com', 'prod', '')$$, '23514', null, 'the tag cannot be blank');

reset role;
select is_empty($$
  select r, p from unnest(array['anon', 'authenticated']) r,
    unnest(array['select', 'insert', 'update', 'delete']) p
  where has_table_privilege(r, 'public.invited_reviewers', p)
$$, 'only the service role can use the table');
select is((select relrowsecurity from pg_class where oid = 'public.invited_reviewers'::regclass), true,
  'row-level security is on');

select * from finish();
rollback;
