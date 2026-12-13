import 'server-only';
import { z } from 'zod';
import type { Admin } from '@/lib/onboarding/store';
import { STYLE_AUDIENCE_MAX_CHARS, STYLE_VOCABULARY_MAX_CHARS } from './style-limits';

export type StyleGuideField = 'audience' | 'styleVocabulary';

 
export type StyleGuide = {
  audience: string; styleVocabulary: string;
  audienceEdited: boolean; styleVocabularyEdited: boolean; regenerating: boolean;
   
  audienceRev: number; styleVocabularyRev: number;
  /** Terminal outcome of the latest tone attempt; a settled Re-generate succeeded only when 'completed'. */
  lastRun: 'completed' | 'failed' | null;
};

/** Server verdict for one carried field; on conflict `value`/`rev` are the current stored ones. */
export type StyleGuideFieldResult = { field: StyleGuideField; value: string; rev: number; edited: boolean; accepted: boolean };

/** One owner write: the edited fields with the revision each edit was based on, from one edit stream. */
export const styleGuideWriteSchema = z.object({
  edits: z.object({
    audience: z.object({
      value: z.string().refine((value) => Array.from(value).length <= STYLE_AUDIENCE_MAX_CHARS, 'too_long'),
      baseRev: z.number().int().nonnegative(),
    }).strict().optional(),
    styleVocabulary: z.object({
      value: z.string().refine((value) => Array.from(value).length <= STYLE_VOCABULARY_MAX_CHARS, 'too_long'),
      baseRev: z.number().int().nonnegative(),
    }).strict().optional(),
  }).strict().refine((edits) => edits.audience !== undefined || edits.styleVocabulary !== undefined, 'edit_required'),
  writer: z.string().uuid(),
  seq: z.number().int().positive(),
}).strict();
export type StyleGuideWrite = z.infer<typeof styleGuideWriteSchema>;

export async function readStyleGuide(admin: Admin, workspaceId: string): Promise<StyleGuide> {
  const { data, error } = await admin.from('tone_profiles')
    .select('audience,style_vocabulary,audience_edited,style_vocabulary_edited,audience_rev,style_vocabulary_rev,active_operation_id,x_voice_last_terminal')
    .eq('workspace_id', workspaceId).maybeSingle();
  if (error) throw new Error('style_guide_read_failed');
  return {
    audience: data?.audience ?? '', styleVocabulary: data?.style_vocabulary ?? '',
    audienceEdited: data?.audience_edited ?? false, styleVocabularyEdited: data?.style_vocabulary_edited ?? false,
    regenerating: Boolean(data?.active_operation_id),
    audienceRev: Number(data?.audience_rev ?? 0), styleVocabularyRev: Number(data?.style_vocabulary_rev ?? 0),
    lastRun: !data?.x_voice_last_terminal ? null : data.x_voice_last_terminal === 'completed' ? 'completed' : 'failed',
  };
}

 
export async function saveStyleGuide(admin: Admin, workspaceId: string, write: StyleGuideWrite): Promise<StyleGuideFieldResult[]> {
  const { data, error } = await admin.rpc('save_style_guide', {
    p_workspace_id: workspaceId, p_edits: write.edits, p_writer: write.writer, p_seq: write.seq,
  });
  if (error) throw new Error('style_guide_save_failed');
  return (data as Array<{ field: StyleGuideField; value: string | null; rev: number | string; edited: boolean; accepted: boolean }>)
    .map((row) => ({ field: row.field, value: row.value ?? '', rev: Number(row.rev), edited: row.edited, accepted: row.accepted }));
}
