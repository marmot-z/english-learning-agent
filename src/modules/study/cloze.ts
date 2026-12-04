import { z } from 'zod';
import type { PreparedWord } from '../words/content.js';

export const clozeAnswersSchema = z.record(z.string().min(1).max(100), z.array(z.string().max(200)).max(8))
  .refine((answers) => Object.keys(answers).length <= 3);
export const clozeGradesSchema = z.object({ results: z.array(z.object({
  collocationId: z.string().min(1), correct: z.boolean(), feedback: z.string().max(2000),
})).min(1).max(3) });
export type ClozeAnswers = z.infer<typeof clozeAnswersSchema>;

export function normalizeClozeAnswer(answer: string): string {
  return answer.toLowerCase().replace(/[^a-z]/g, '');
}

export function gradeCloze(word: PreparedWord, answers: ClozeAnswers): z.infer<typeof clozeGradesSchema> {
  const results = (word.reviewContent?.clozeExercises ?? []).map((exercise) => {
    const errors = exercise.answers.flatMap((expected, index) => {
      const submitted = normalizeClozeAnswer(answers[exercise.collocationId]?.[index] ?? '');

      return submitted && submitted === normalizeClozeAnswer(expected) ? [] : [`第${index + 1}空应填 ${expected}。`];
    });

    return { collocationId: exercise.collocationId, correct: errors.length === 0, feedback: errors.join('') };
  });

  return { results };
}

