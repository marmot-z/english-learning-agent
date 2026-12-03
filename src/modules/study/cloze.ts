import { z } from 'zod';
import type { PreparedWord } from '../words/content.js';

export const clozeAnswersSchema = z.record(z.string().min(1).max(100), z.array(z.string().max(200)).max(8))
  .refine((answers) => Object.keys(answers).length <= 3);
export const clozeGradesSchema = z.object({ results: z.array(z.object({
  collocationId: z.string().min(1), correct: z.boolean(), feedback: z.string().max(2000),
})).min(1).max(3) });
export type ClozeAnswers = z.infer<typeof clozeAnswersSchema>;
export type ClozeGrader = (word: PreparedWord, answers: ClozeAnswers, signal: AbortSignal) => Promise<unknown>;

