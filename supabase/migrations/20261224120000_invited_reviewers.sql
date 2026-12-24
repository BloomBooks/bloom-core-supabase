-- People who may comment on books that are not drafts, though they neither uploaded them nor are staff.
--
-- Each row lets one email address review the books on one Parse server that have one tag. The
-- reviewComments function reads this table. Only the service role can use it: it holds people's
-- addresses. To invite or remove someone, add or delete a row in the SQL editor; never put a
-- person's address in this repository, which is public.

create table public.invited_reviewers (
  -- Lower case, so that the function finds a person however they capitalize their address.
  email text not null check (email = lower(btrim(email)) and email like '%_@_%'),
  parse_environment text not null check (parse_environment in ('prod', 'dev', 'unit-test')),
  book_tag text not null check (book_tag = btrim(book_tag) and book_tag <> ''),
  created_at timestamptz not null default now(),
  primary key (email, parse_environment, book_tag)
);

comment on column public.invited_reviewers.email is
  'The address that the person signs in to Bloom Library with, in lower case.';
comment on column public.invited_reviewers.parse_environment is
  'As in review_comments: prod is bloomlibrary.org, dev is dev.bloomlibrary.org.';
comment on column public.invited_reviewers.book_tag is
  'The person may review the books that have this whole tag in Parse, such as tag:my-project.';

-- Supabase grants everything on new tables in public to anon and authenticated.
alter table public.invited_reviewers enable row level security;
revoke all on public.invited_reviewers from anon, authenticated;
grant all on public.invited_reviewers to service_role;
