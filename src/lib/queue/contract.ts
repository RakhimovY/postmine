import { z } from 'zod';

export const queueScheduleRowSchema = z.object({
  time: z.string(),
  days: z.array(z.boolean()),
}).strict();
export type QueueScheduleRow = z.infer<typeof queueScheduleRowSchema>;

export const queueScheduleSchema = z.object({
  rows: z.array(queueScheduleRowSchema),
  timeZone: z.string(),
  revision: z.number().int().positive(),
}).strict();
export type QueueSchedule = z.infer<typeof queueScheduleSchema>;

export const putQueueScheduleRequestSchema = z.object({
  rows: z.array(queueScheduleRowSchema),
  timeZone: z.string(),
  expectedRevision: z.number().int().nonnegative(),
}).strict();
export type PutQueueScheduleRequest = z.infer<typeof putQueueScheduleRequestSchema>;

/** `seed` (opaque, per account) appears only without a saved schedule: it seeds the one-time initial pattern. */
export const queueScheduleResponseSchema = z.object({ schedule: queueScheduleSchema.nullable(), seed: z.string().optional() }).strict();

export const putQueueScheduleResponseSchema = z.object({
  schedule: queueScheduleSchema,
  moved: z.array(z.object({ id: z.string().uuid(), from: z.string().datetime(), to: z.string().datetime() }).strict()),
}).strict();
export type PutQueueScheduleResponse = z.infer<typeof putQueueScheduleResponseSchema>;

export const queueSlotsQuerySchema = z.object({ fromUtc: z.string().datetime(), toUtc: z.string().datetime() })
  .strict().refine((value) => {
    const span = Date.parse(value.toUtc) - Date.parse(value.fromUtc);
    return span > 0 && span <= 366 * 86_400_000;
  }, { message: 'slots_range_invalid' });
export const slotsResponseSchema = z.object({
  slots: z.array(z.object({ at: z.string().datetime(), label: z.string() }).strict()),
}).strict();
export type SlotsResponse = z.infer<typeof slotsResponseSchema>;
