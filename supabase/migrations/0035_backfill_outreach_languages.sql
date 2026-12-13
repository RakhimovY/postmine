
update public.project_profiles
set brand_voice = jsonb_set(
      coalesce(brand_voice, '{}'::jsonb),
      '{outreach_languages}',
      '["ru", "en"]'::jsonb,
      true
    )
where not (coalesce(brand_voice, '{}'::jsonb) ? 'outreach_languages')
  and coalesce(brand_voice, '{}'::jsonb) ? 'public_copy_languages'
  and exists (
    select 1
    from jsonb_array_elements_text(brand_voice -> 'public_copy_languages') as lang
    where lower(trim(lang)) = 'ru'
  );
