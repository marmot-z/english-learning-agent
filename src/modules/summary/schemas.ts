import { z } from 'zod';
import { translationGradeSchema, translationErrorSpansSchema } from '../study/translation.js';
import type { StudySummary, SummaryWord } from './types.js';

export const assessmentContentSchema = z.object({
  score: z.number().int().min(0).max(100),
  evaluation: z.string().trim().min(1).max(120),
});
export const MAX_TRANSLATION_SUGGESTIONS = 5;
const translationPrioritySchema = z.object({
  level: z.enum(['basic', 'intermediate', 'advanced']),
  frequency: z.enum(['common', 'occasional', 'rare']),
});
export const suggestionsContentSchema = z.object({
  spellingSuggestions: z.array(z.object({
    topicId: z.number().int().positive(),
    advice: z.string().trim().min(1).max(160),
  })),
  translationGroups: z.array(z.object({
    errorType: z.string().trim().min(1).max(40),
    rule: z.string().trim().min(1).max(240),
    priority: translationPrioritySchema.optional(),
    evidenceIds: z.array(z.string().min(1)).min(1),
    examples: z.array(z.object({
      evidenceId: z.string().min(1),
      correctedEn: z.string().trim().min(1).max(2000),
      errorSpanIndices: z.array(z.number().int().nonnegative()).max(32).catch([]).optional(),
    })).min(1),
  })),
});
export const summaryStatusSchema = z.enum(['idle', 'generating', 'ready', 'failed']);
const optionalCount = z.number().int().nonnegative().nullable();
const summaryWordSchema = z.object({
  topicId: z.number().int().positive(),
  word: z.string(),
  meanings: z.array(z.string()),
  collocations: z.array(z.object({ collocationId: z.string(), phrase: z.string(), chinese: z.string() })),
  recorded: z.boolean(),
  translationStats: z.object({ attempts: optionalCount, errors: optionalCount }),
  spelling: z.object({
    attempts: optionalCount,
    errors: optionalCount,
    hintUsed: z.boolean().nullable(),
    hintedCorrect: z.boolean().nullable(),
    independentCorrect: z.boolean().nullable(),
    skipped: z.boolean(),
    skipReason: z.string().nullable(),
  }),
  listening: z.object({
    attempts: optionalCount,
    errors: optionalCount,
    correct: z.boolean().nullable(),
    skipped: z.boolean(),
    skipReason: z.string().nullable(),
  }),
  translations: z.array(z.object({
    collocationId: z.string(),
    chinese: z.string(),
    referenceEn: z.string(),
    hint: z.string(),
    hintUsed: z.boolean().nullable(),
    attempts: z.array(z.object({
      evidenceId: z.string(),
      answer: z.string(),
      grade: translationGradeSchema.shape.grade,
      feedback: z.string(),
      suggestedEn: z.string(),
      errorSpans: translationErrorSpansSchema,
    })),
  })),
}) satisfies z.ZodType<SummaryWord>;

export const studySummarySchema = z.object({
  sessionId: z.string().uuid(),
  bookId: z.number().int().positive(),
  completedAt: z.string().datetime(),
  totalWords: z.number().int().nonnegative(),
  newTopicIds: z.array(z.number().int().positive()),
  reviewTopicIds: z.array(z.number().int().positive()),
  incompleteRecords: z.boolean(),
  metrics: z.object({
    spellingErrors: optionalCount,
    listeningErrors: optionalCount,
    translationErrors: optionalCount,
    skippedStages: z.number().int().nonnegative(),
  }),
  words: z.array(summaryWordSchema),
  evidence: z.array(z.object({
    id: z.string(),
    questionId: z.string(),
    topicId: z.number().int().positive(),
    word: z.string(),
    kind: z.enum(['translation', 'spelling', 'listening']),
    answer: z.string(),
    expectedAnswer: z.string(),
    feedback: z.string(),
    grade: translationGradeSchema.shape.grade.nullable(),
    chinese: z.string().nullable(),
    errorSpans: translationErrorSpansSchema,
  })),
  assessment: z.object({
    status: summaryStatusSchema,
    score: assessmentContentSchema.shape.score.nullable(),
    evaluation: assessmentContentSchema.shape.evaluation.nullable(),
    error: z.string().nullable(),
  }),
  suggestions: suggestionsContentSchema.extend({ status: summaryStatusSchema, error: z.string().nullable() }),
}) satisfies z.ZodType<StudySummary>;
