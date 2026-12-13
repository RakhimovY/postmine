alter table public.project_chat_turns
  add column if not exists source_text text
  check (source_text is null or char_length(source_text) between 1 and 25000);
