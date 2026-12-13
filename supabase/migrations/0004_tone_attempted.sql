
alter table tone_profiles
  add column attempted_at timestamptz;

comment on column tone_profiles.attempted_at is
  'when tone detection was last attempted (success or insufficient). Auto-detect on /compose fires only while this is null.';

comment on column tone_profiles.source is
  'preset | detected | none. none = detection was attempted but found no usable profile (marker-only row carrying attempted_at).';
