import { z } from 'zod';
import type { StudySession } from '../study/session.js';
import { normalizeTranslationErrorSpans, translationGradeSchema } from '../study/translation.js';
import type { StudySummary, SummaryWord, SummaryEvidence, StoredSummaryAction } from './types.js';
import { isTranslationError } from './validators.js';

// Receipts intentionally omit prepared words. Keep this projection independent of the evolving live-session schema.
const receiptSchema = z.object({
  id: z.string(),
  userId: z.number().int(),
  bookId: z.number().int(),
  revision: z.number().int().nonnegative(),
  currentIndex: z.number().int().nonnegative(),
  stage: z.string(),
  lastAnswer: z.enum(['incorrect', 'correct']).nullable().optional(),
  grades: z.array(translationGradeSchema).optional(),
  listening: z.object({ options: z.array(z.object({ topicId: z.number(), word: z.string() })) }).nullable().optional(),
});
const receiptCommandSchema = z.object({
  sessionId: z.string(),
  type: z.enum(['save_draft', 'hint', 'next', 'previous', 'spell', 'listen', 'skip']).optional(),
  answer: z.string().optional(),
  topicId: z.number().int().optional(),
  collocationId: z.string().optional(),
  answers: z.record(z.string(), z.string()).optional(),
});

export function parseStoredJson(value: unknown): unknown {
  if (typeof value !== 'string') {
    return null;
  }

  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

export function buildStudySummary(session: StudySession, completedAt: string, actions: StoredSummaryAction[]): StudySummary {
  if (session.reviewTopicIds.length) {
    const reviewIds = new Set(session.reviewTopicIds);
    const projected = {
      ...session,
      reviewTopicIds: [],
      topicIds: session.topicIds.filter((id) => !reviewIds.has(id)),
      words: session.words.filter((word) => !reviewIds.has(word.topicId)),
      skips: session.skips.filter((item) => !reviewIds.has(item.topicId)),
      currentIndex: session.currentIndex - session.reviewTopicIds.length,
    };
    const newActions = actions.flatMap((action) => {
      const raw = parseStoredJson(action.resultJson);

      if (!raw || typeof raw !== 'object' || !('actionTopicId' in raw) ||
        typeof raw.actionTopicId !== 'number') {
        return [{ ...action, resultJson: null }];
      }

      if (reviewIds.has(raw.actionTopicId)) {
        return [];
      }

      const result = receiptSchema.safeParse(raw);

      if (!result.success) {
        return [action];
      }

      return [{ ...action, resultJson: JSON.stringify({
        ...result.data, currentIndex: result.data.currentIndex - session.reviewTopicIds.length,
      }) }];
    });

    return buildStudySummary(projected, completedAt, newActions);
  }

  const words: SummaryWord[] = session.words.map((word) => {
    const spellingSkip = session.skips.find((item) => item.topicId === word.topicId && item.stage === 'spelling');
    const listeningSkip = session.skips.find((item) => item.topicId === word.topicId && item.stage === 'listening');

    return {
      topicId: word.topicId,
      word: word.details.word,
      meanings: word.aiContent.commonMeanings.map((item) => item.chinese),
      collocations: word.aiContent.collocations.map(({ collocationId, phrase, chinese }) => ({ collocationId, phrase, chinese })),
      recorded: true,
      translationStats: { attempts: 0, errors: 0 },
      spelling: { attempts: 0, errors: 0, hintUsed: false, hintedCorrect: false, independentCorrect: false, skipped: !!spellingSkip, skipReason: spellingSkip?.reason ?? null },
      listening: { attempts: 0, errors: 0, correct: false, skipped: !!listeningSkip, skipReason: listeningSkip?.reason ?? null },
      translations: word.aiContent.exercises.map((exercise) => ({
        collocationId: exercise.collocationId,
        chinese: exercise.chinese,
        referenceEn: exercise.referenceEn,
        hint: exercise.hint,
        hintUsed: false,
        attempts: [],
      })),
    };
  });
  const evidence: SummaryEvidence[] = [];
  const listeningForms = new Map<number, string>();
  let damaged = false;
  const actionIds = new Set<string>();
  const receipts = actions.flatMap((action) => {
    if (actionIds.has(action.actionId)) {
      return [];
    }

    actionIds.add(action.actionId);
    const command = receiptCommandSchema.safeParse(parseStoredJson(action.requestJson));
    const result = receiptSchema.safeParse(parseStoredJson(action.resultJson));

    if (!command.success || !result.success || command.data.sessionId !== session.id || result.data.id !== session.id ||
      result.data.userId !== session.userId || result.data.bookId !== session.bookId) {
      damaged = true;

      return [];
    }

    return [{ actionId: action.actionId, command: command.data, result: result.data }];
  }).sort((left, right) => left.result.revision - right.result.revision);

  for (const { actionId, command, result } of receipts) {
    if (command.type === 'skip') {
      continue;
    }

    const index = command.type === 'listen' && result.stage !== 'listening' ? result.currentIndex - 1 : result.currentIndex;
    const word = words[index];

    if (!word) {
      damaged = true;
      continue;
    }

    if (command.type !== 'listen' || result.stage === 'listening') {
      const correctOption = result.listening?.options.find((item) => item.topicId === word.topicId);

      if (correctOption) {
        listeningForms.set(word.topicId, correctOption.word);
      }
    }

    if (command.type === 'next' || command.type === 'previous' || command.type === 'save_draft') {
      continue;
    }

    if (command.type === 'hint') {
      if (result.stage === 'spelling') {
        word.spelling.hintUsed = true;
      } else {
        const exercise = word.translations.find((item) => item.collocationId === command.collocationId);

        if (exercise) {
          exercise.hintUsed = true;
        } else {
          damaged = true;
        }
      }

      continue;
    }

    if (command.type === 'spell') {
      if (command.answer === undefined) {
        damaged = true;
        continue;
      }

      const correct = command.answer.trim().toLowerCase() === word.word.trim().toLowerCase();
      word.spelling.attempts = (word.spelling.attempts ?? 0) + 1;
      word.spelling.errors = (word.spelling.errors ?? 0) + (correct ? 0 : 1);

      if (correct && result.stage === 'translation') {
        word.spelling.independentCorrect = true;
      } else if (correct) {
        word.spelling.hintUsed = true;
        word.spelling.hintedCorrect = true;
      }

      evidence.push({
        id: `${actionId}:spelling`, questionId: `${word.topicId}:spelling`, topicId: word.topicId, word: word.word, kind: 'spelling', answer: command.answer,
        expectedAnswer: word.word, feedback: correct ? '拼写正确。' : '拼写有误。', grade: correct ? 'perfect' : 'incorrect', chinese: null,
      });
      continue;
    }

    if (command.type === 'listen') {
      if (command.topicId === undefined) {
        damaged = true;
        continue;
      }

      const correct = command.topicId === word.topicId;
      word.listening.attempts = (word.listening.attempts ?? 0) + 1;
      word.listening.errors = (word.listening.errors ?? 0) + (correct ? 0 : 1);
      word.listening.correct ||= correct;
      const expectedAnswer = listeningForms.get(word.topicId);
      const answer = correct ? expectedAnswer : result.listening?.options.find((item) => item.topicId === command.topicId)?.word;

      if (answer && expectedAnswer) {
        evidence.push({
          id: `${actionId}:listening`, questionId: `${word.topicId}:listening`, topicId: word.topicId, word: word.word, kind: 'listening', answer,
          expectedAnswer, feedback: correct ? '听辨正确。' : '例句听辨选择有误。', grade: correct ? 'perfect' : 'incorrect', chinese: null,
        });
      }

      continue;
    }

    if (command.type === undefined && command.answers && result.grades &&
      result.grades.length === word.translations.length && new Set(result.grades.map((item) => item.collocationId)).size === word.translations.length) {
      for (const grade of result.grades) {
        const exercise = word.translations.find((item) => item.collocationId === grade.collocationId);
        const answer = command.answers[grade.collocationId];

        if (!exercise || answer === undefined) {
          damaged = true;
          continue;
        }

        const evidenceId = `${actionId}:${grade.collocationId}`;
        const errorSpans = grade.grade === 'perfect' ? [] : normalizeTranslationErrorSpans(answer, grade.errorSpans);
        exercise.attempts.push({
          evidenceId, answer, grade: grade.grade, feedback: grade.feedback, suggestedEn: grade.suggestedEn, errorSpans,
        });
        evidence.push({
          id: evidenceId, questionId: `${word.topicId}:${grade.collocationId}`, topicId: word.topicId, word: word.word, kind: 'translation', answer,
          expectedAnswer: grade.suggestedEn, feedback: grade.feedback, grade: grade.grade, chinese: exercise.chinese,
          errorSpans,
        });
      }
    } else {
      damaged = true;
    }
  }

  for (const word of words) {
    word.recorded = !damaged && (word.spelling.independentCorrect === true || word.spelling.skipped) &&
      (word.listening.correct === true || word.listening.skipped) && word.translations.every((item) => item.attempts.length > 0);

    if (!word.recorded) {
      word.spelling.attempts = null;
      word.spelling.errors = null;
      word.spelling.hintUsed = word.spelling.hintUsed ? true : null;
      word.spelling.hintedCorrect = word.spelling.hintedCorrect ? true : null;
      word.spelling.independentCorrect = word.spelling.independentCorrect ? true : null;
      word.listening.attempts = null;
      word.listening.errors = null;
      word.listening.correct = word.listening.correct ? true : null;

      for (const exercise of word.translations) {
        exercise.hintUsed = exercise.hintUsed ? true : null;
      }
    }

    word.translationStats = {
      attempts: word.recorded ? word.translations.reduce((sum, exercise) => sum + exercise.attempts.length, 0) : null,
      errors: word.recorded ? word.translations.reduce(
        (sum, exercise) => sum + exercise.attempts.filter((attempt) => isTranslationError(attempt.grade)).length, 0,
      ) : null,
    };
  }

  const incompleteRecords = damaged || words.length !== session.topicIds.length || words.some((word) => !word.recorded);

  return {
    sessionId: session.id,
    bookId: session.bookId,
    completedAt,
    totalWords: session.topicIds.length,
    newTopicIds: [...session.topicIds],
    reviewTopicIds: [],
    incompleteRecords,
    metrics: {
      spellingErrors: incompleteRecords ? null : words.reduce((sum, word) => sum + (word.spelling.errors ?? 0), 0),
      listeningErrors: incompleteRecords ? null : words.reduce((sum, word) => sum + (word.listening.errors ?? 0), 0),
      translationErrors: incompleteRecords ? null : words.reduce((sum, word) => sum + word.translations.reduce(
        (count, exercise) => count + exercise.attempts.filter((attempt) => ['pattern_only', 'incorrect'].includes(attempt.grade)).length, 0,
      ), 0),
      skippedStages: session.skips.length,
    },
    words,
    evidence,
    assessment: { status: 'idle', score: null, evaluation: null, error: null },
    suggestions: { status: 'idle', spellingSuggestions: [], translationGroups: [], error: null },
  };
}
