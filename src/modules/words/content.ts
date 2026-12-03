import { z } from 'zod';
import type { ReviewContent } from './review.js';

const text = z.string().trim().min(1);

export const topicKeySchema = z.object({
  topic_id: z.number().int().positive(),
  word_level_id: z.number().int().positive(),
  tag_id: z.number().int(),
});

export const wordDetailsSchema = z.object({
  version: z.literal(2),
  topicKey: topicKeySchema,
  topicId: z.number().int().positive(),
  word: text,
  accentUs: z.string(),
  accentUk: z.string(),
  audioUs: z.string(),
  audioUk: z.string(),
  meanings: z.array(z.object({ partOfSpeech: z.string(), chinese: text })),
  sentences: z.array(z.object({ english: text, chinese: z.string(), audio: z.string(), image: z.string() })),
  phrases: z.array(z.object({ phrase: text, chinese: z.string() })),
  variants: z.array(text),
  optionTopicIds: z.array(z.number().int().positive()),
  options: z.array(z.object({ topicId: z.number().int().positive(), word: text, chinese: z.string().optional() })),
  unavailableOptionIds: z.array(z.number().int().positive()),
  optionsReady: z.boolean(),
});

export const aiContentSchema = z
  .object({
    commonMeanings: z
      .array(z.object({ partOfSpeech: z.string(), chinese: text }))
      .min(1)
      .max(3),
    collocations: z
      .array(z.object({ collocationId: text, phrase: text, chinese: text, exampleEn: text, exampleCn: text }))
      .min(1)
      .max(3),
    exercises: z
      .array(z.object({ collocationId: text, chinese: text, referenceEn: text, hint: text }))
      .min(1)
      .max(3),
  })
  .refine(({ collocations, exercises }) => {
    const ids = new Set(collocations.map((item) => item.collocationId));

    return (
      ids.size === collocations.length &&
      exercises.length === ids.size &&
      new Set(exercises.map((item) => item.collocationId)).size === ids.size &&
      exercises.every(
        (item) =>
          ids.has(item.collocationId) &&
          item.referenceEn.trim().toLowerCase() !==
            collocations
              .find((entry) => entry.collocationId === item.collocationId)
              ?.exampleEn.trim()
              .toLowerCase(),
      )
    );
  }, '搭配与练习必须唯一对应，练习须区别于教学例句');

export const cachedAiSchema = z.object({ version: z.literal(2), content: aiContentSchema });
export type TopicKey = z.infer<typeof topicKeySchema>;
export type WordDetails = z.infer<typeof wordDetailsSchema>;
export type AiContent = z.infer<typeof aiContentSchema>;
export interface PreparedWord {
  topicId: number;
  details: WordDetails;
  aiContent: AiContent;
  reviewContent?: ReviewContent;
}

export function translationExercises(word: PreparedWord): AiContent['exercises'] {
  return word.reviewContent?.exercises ?? word.aiContent.exercises;
}

export interface PreparationResult {
  sessionId: string | null;
  topicIds: number[];
  succeeded: number;
  failed: number;
  complete: boolean;
  readyToStudy: boolean;
}

export type PreparationUpdate =
  | { type: 'selected'; topicIds: number[] }
  | { type: 'progress'; stage: 'loading_details' | 'generating' | 'saving'; completed: number; total: number }
  | { type: 'word_ready'; word: PreparedWord }
  | { type: 'word_error'; topicId: number; message: string };

export type WordGenerator = (words: WordDetails[], signal: AbortSignal) => Promise<unknown>;
