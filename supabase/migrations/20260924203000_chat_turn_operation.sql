alter table public.project_chat_turns
  add column composer_operation text
  constraint project_chat_turns_composer_operation_check
  check (composer_operation in ('adapt_voice'));
