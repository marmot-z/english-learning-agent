import { z } from 'zod';
import type { AiContent, WordDetails } from './content.js';

const text = z.string().trim().min(1);
// Keep legacy session snapshots readable; new generation has stricter limits below.
export const reviewContentSchema = z.object({
  clozeExercises: z.array(z.object({
    collocationId: text,
    chinese: text,
    parts: z.array(z.string()).min(2).max(9),
    answers: z.array(text.max(200)).min(1).max(8),
  }).refine(
    (item) => item.parts.length === item.answers.length + 1 && item.parts.some((part) => part.trim()),
    '空位与答案数量不匹配',
  )).min(1).max(3),
  exercises: z.array(z.object({ collocationId: text, chinese: text, referenceEn: text, hint: text })).min(1).max(3),
});
export type ReviewContent = z.infer<typeof reviewContentSchema>;
export type ReviewGenerator = (details: WordDetails, source: AiContent, signal: AbortSignal) => Promise<unknown>;

export function clozeSentence(exercise: ReviewContent['clozeExercises'][number]): string {
  return exercise.parts.map((part, index) => part + (exercise.answers[index] ?? '')).join('');
}

function validateClozeDifficulty(exercise: ReviewContent['clozeExercises'][number]): void {
  if (exercise.answers.length > 4 || exercise.answers.some((answer) => !/^[a-z]+(?:['’-][a-z]+)*$/i.test(answer))) {
    throw new Error('每题最多4个空，每空只能填写一个单词');
  }

  if (!exercise.parts.some((part) => /[a-z]/i.test(part))) {
    throw new Error('填空题须保留英文句子提示');
  }

  let consecutive = 0;

  for (let index = 0; index < exercise.answers.length; index++) {
    const separator = exercise.parts[index] ?? '';
    consecutive = index === 0 || /[a-z]/i.test(separator) ? 1 : consecutive + 1;

    if (consecutive > 3) {
      throw new Error('连续空位最多3个，请保留中间的英文单词');
    }
  }
}

export function validateReviewContent(value: unknown, source: AiContent): ReviewContent {
  const content = reviewContentSchema.parse(value);

  for (const exercise of content.clozeExercises) {
    validateClozeDifficulty(exercise);
  }

  const ids = source.collocations.map((item) => item.collocationId);
  const matches = (items: { collocationId: string }[]) => items.length === ids.length &&
    new Set(items.map((item) => item.collocationId)).size === ids.length && items.every((item) => ids.includes(item.collocationId));

  if (!matches(content.clozeExercises) || !matches(content.exercises)) {
    throw new Error('复习题须完整覆盖原搭配');
  }

  const normalize = (sentence: string) => sentence.toLowerCase().replace(/[\p{P}\p{Z}\s]/gu, '');
  const previous = new Set([
    ...source.collocations.map((item) => item.exampleEn), ...source.exercises.map((item) => item.referenceEn),
    ...content.clozeExercises.map(clozeSentence),
  ].map(normalize));

  if (content.exercises.some((item) => previous.has(normalize(item.referenceEn)))) {
    throw new Error('复习翻译题不能重复已有句子');
  }

  return {
    clozeExercises: ids.flatMap((id) => content.clozeExercises.filter((item) => item.collocationId === id)),
    exercises: ids.flatMap((id) => content.exercises.filter((item) => item.collocationId === id)),
  };
}

