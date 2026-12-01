import type { z } from 'zod';
import type { TranslationErrorSpan, translationGradeSchema } from '../study/translation.js';
import type { assessmentContentSchema, suggestionsContentSchema } from './schemas.js';

export type SummaryStatus = 'idle' | 'generating' | 'ready' | 'failed';
export type SummaryPart = 'assessment' | 'suggestions';
export type SummaryGrade = z.infer<typeof translationGradeSchema>['grade'];
export interface SummaryEvidence {
  id: string;
  questionId: string;
  topicId: number;
  word: string;
  kind: 'translation' | 'spelling' | 'listening';
  answer: string;
  expectedAnswer: string;
  feedback: string;
  grade: SummaryGrade | null;
  chinese: string | null;
  errorSpans?: TranslationErrorSpan[];
}
export interface SummaryTranslationAttempt {
  evidenceId: string;
  answer: string;
  grade: SummaryGrade;
  feedback: string;
  suggestedEn: string;
  errorSpans?: TranslationErrorSpan[];
}
export interface SummaryWord {
  topicId: number;
  word: string;
  meanings: string[];
  collocations: { collocationId: string; phrase: string; chinese: string }[];
  recorded: boolean;
  translationStats: { attempts: number | null; errors: number | null };
  spelling: {
    attempts: number | null;
    errors: number | null;
    hintUsed: boolean | null;
    hintedCorrect: boolean | null;
    independentCorrect: boolean | null;
    skipped: boolean;
    skipReason: string | null;
  };
  listening: {
    attempts: number | null;
    errors: number | null;
    correct: boolean | null;
    skipped: boolean;
    skipReason: string | null;
  };
  translations: {
    collocationId: string;
    chinese: string;
    referenceEn: string;
    hint: string;
    hintUsed: boolean | null;
    attempts: SummaryTranslationAttempt[];
  }[];
}

export type AssessmentContent = z.infer<typeof assessmentContentSchema>;
export type SuggestionsContent = z.infer<typeof suggestionsContentSchema>;
export interface StudySummary {
  sessionId: string;
  bookId: number;
  completedAt: string;
  totalWords: number;
  newTopicIds: number[];
  reviewTopicIds: number[];
  incompleteRecords: boolean;
  metrics: { spellingErrors: number | null; listeningErrors: number | null; translationErrors: number | null; skippedStages: number };
  words: SummaryWord[];
  evidence: SummaryEvidence[];
  assessment: { status: SummaryStatus; score: number | null; evaluation: string | null; error: string | null };
  suggestions: SuggestionsContent & { status: SummaryStatus; error: string | null };
}
export interface SummaryHistoryItem {
  sessionId: string;
  bookId: number;
  completedAt: string;
  totalWords: number;
  assessmentStatus: SummaryStatus;
  suggestionsStatus: SummaryStatus;
  score: number | null;
  evaluation: string | null;
}
export interface AssessmentHistoryItem {
  sessionId: string;
  bookId: number;
  completedAt: string;
  totalWords: number;
  score: number;
  evaluation: string;
}
export interface StoredSummaryAction {
  actionId: string;
  requestJson: unknown;
  resultJson: unknown;
}

export type StudyAssessmentGenerator = (
  summary: StudySummary,
  history: AssessmentHistoryItem[],
  signal: AbortSignal,
) => Promise<unknown>;
export type StudySuggestionsGenerator = (summary: StudySummary, signal: AbortSignal) => Promise<unknown>;
