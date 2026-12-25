-- The private bucket for transcripts of conversations in Bloom's AI Helper, from people who turned
-- that on. No policy lets anyone at its files, so only the service role can read or write them.
-- The aiTranscripts function writes them.

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('ai-transcripts', 'ai-transcripts', false, 10 * 1024 * 1024, array['application/zip']);
