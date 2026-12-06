import { z } from "zod";

export const experimentalId = z.string().regex(/^[a-f0-9]{24}$/i).transform((id) => id.toLowerCase());
export const experimentalGroupTarget = z.object({
  communityId: experimentalId,
  groupId: experimentalId
}).strict();
export const experimentalPage = z.object({
  after: experimentalId.optional(),
  limit: z.string().regex(/^\d{1,2}$/).transform(Number).pipe(z.number().int().min(1).max(50)).optional()
}).strict();

export type ExperimentalGroupTarget = z.infer<typeof experimentalGroupTarget>;
export type ExperimentalPage = z.infer<typeof experimentalPage>;
