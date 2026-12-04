import { randomInt } from 'node:crypto';
import { z } from 'zod';
import { RequestError } from '../../shared/request-error.js';
import { aiContentSchema, wordDetailsSchema, translationExercises } from '../words/content.js';
import { reviewContentSchema } from '../words/review.js';
import { clozeAnswersSchema, clozeGradesSchema } from './cloze.js';
import type { PreparedWord } from '../words/content.js';
import { translationGradeSchema } from './translation.js';

export const sessionSchema = z.object({
  id: z.string(),
  userId: z.number().int().positive(),
  bookId: z.number().int().positive(),
  revision: z.number().int().nonnegative(),
  lastActionId: z.string().nullable().default(null),
  status: z.enum(['preparing', 'learning', 'completed']),
  topicIds: z.array(z.number().int().positive()),
  reviewTopicIds: z.array(z.number().int().positive()).default([]),
  clozeAnswers: clozeAnswersSchema.default({}),
  clozeGrades: z.array(clozeGradesSchema.shape.results.element).max(3).default([]),
  words: z.array(z.object({
    topicId: z.number().int().positive(),
    details: wordDetailsSchema,
    aiContent: aiContentSchema,
    reviewContent: reviewContentSchema.optional(),
  })),
  currentIndex: z.number().int().nonnegative(),
  stage: z.enum([
    'basic', 'collocations', 'spelling', 'translation', 'feedback', 'listening',
    'cloze', 'cloze_feedback', 'review_usage', 'completed',
  ]),
  collocationIndex: z.number().int().nonnegative(),
  spelling: z.string(),
  translations: z.record(z.string(), z.string()),
  spellingHint: z.boolean(),
  translationHints: z.array(z.string()),
  spellingMask: z.string(),
  grades: z.array(translationGradeSchema),
  grading: z.boolean(),
  lastAnswer: z.enum(['incorrect', 'correct']).nullable(),
  listening: z
    .object({
      sentence: z.string(),
      audio: z.string(),
      options: z.array(z.object({ topicId: z.number(), word: z.string(), chinese: z.string().optional() })),
    })
    .nullable(),
  skips: z.array(z.object({ topicId: z.number(), stage: z.enum(['spelling', 'listening']), reason: z.string() })),
});
export type StudySession = z.infer<typeof sessionSchema>;

export const commandContext = z.object({
  sessionId: z.string().uuid(),
  bookRevision: z.number().int().nonnegative(),
  expectedRevision: z.number().int().nonnegative(),
  actionId: z.string().uuid(),
});
const answersSchema = z.record(z.string().min(1).max(100), z.string().max(2000)).refine((value) => Object.keys(value).length <= 3);
export const actionSchema = commandContext.and(
  z.discriminatedUnion('type', [
    z.object({
      type: z.literal('save_draft'), spelling: z.string().max(200),
      translations: answersSchema, clozeAnswers: clozeAnswersSchema.optional(),
    }),
    z.object({ type: z.literal('hint'), collocationId: z.string().max(100).optional() }),
    z.object({ type: z.literal('next') }),
    z.object({ type: z.literal('previous') }),
    z.object({ type: z.literal('spell'), answer: z.string().trim().min(1).max(200) }),
    z.object({ type: z.literal('listen'), topicId: z.number().int().positive() }),
    z.object({ type: z.literal('skip'), reason: z.enum(['missing_resource', 'playback_error']) }),
  ]),
);
export const gradeCommandSchema = commandContext.extend({ answers: answersSchema });
export type StudyAction = z.infer<typeof actionSchema>;
export type GradeCommand = z.infer<typeof gradeCommandSchema>;
export const clozeCommandSchema = commandContext.extend({ type: z.literal('grade_cloze'), answers: clozeAnswersSchema });
export type ClozeCommand = z.infer<typeof clozeCommandSchema>;
export type GradingCommand = GradeCommand | ClozeCommand;

export function isClozeCommand(command: GradingCommand): command is ClozeCommand {
  return 'type' in command && command.type === 'grade_cloze';
}

export function spellingMask(word: string): string {
  const letters = [...word];
  const indices = letters.flatMap((letter, index) => (/[a-z]/i.test(letter) ? [index] : []));
  const hidden = Math.max(1, Math.ceil(indices.length / 2));

  for (let index = indices.length - 1; index > 0; index--) {
    const other = randomInt(index + 1);
    const value = indices[index];
    const replacement = indices[other];

    if (value !== undefined && replacement !== undefined) {
      indices[index] = replacement;
      indices[other] = value;
    }
  }

  for (const index of indices.slice(0, hidden)) {
    letters[index] = '_';
  }

  return letters.join('');
}

export function createListening(word: PreparedWord): StudySession['listening'] {
  const forms = [...new Set([word.details.word, ...word.details.variants].filter(Boolean))];
  let selected: { sentence: string; audio: string; form: string } | null = null;

  for (const form of forms) {
    const escaped = form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const expression = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'giu');
    const sentence = word.details.sentences.find((item) => item.audio && expression.test(item.english));

    if (sentence) {
      expression.lastIndex = 0;
      const match = sentence.english.match(expression)?.[0];
      selected = { sentence: sentence.english.replace(expression, '____'), audio: sentence.audio, form: match ?? form };
      break;
    }
  }

  if (!selected) {
    return null;
  }

  const seen = new Set([selected.form.toLowerCase(), word.details.word.toLowerCase()]);
  const options: NonNullable<StudySession['listening']>['options'] = [
    { topicId: word.topicId, word: selected.form, chinese: word.details.meanings.map((item) => item.chinese).join('；') },
  ];

  for (const option of word.details.options) {
    if (option.topicId !== word.topicId && !seen.has(option.word.toLowerCase())) {
      seen.add(option.word.toLowerCase());
      options.push(option);
    }
  }

  if (options.length < 2) {
    return null;
  }

  for (let index = options.length - 1; index > 0; index--) {
    const other = randomInt(index + 1);
    const value = options[index];
    const replacement = options[other];

    if (value && replacement) {
      options[index] = replacement;
      options[other] = value;
    }
  }

  return { sentence: selected.sentence, audio: selected.audio, options };
}

export function initializeWord(session: StudySession): void {
  const word = session.words[session.currentIndex];
  session.collocationIndex = 0;
  session.spelling = '';
  session.translations = Object.fromEntries(word ? translationExercises(word).map((item) => [item.collocationId, '']) : []);
  session.clozeAnswers = Object.fromEntries(
    word?.reviewContent?.clozeExercises.map((item) => [item.collocationId, item.answers.map(() => '')]) ?? [],
  );
  session.clozeGrades = [];
  session.spellingHint = false;
  session.translationHints = [];
  session.spellingMask = word ? spellingMask(word.details.word) : '';
  session.grades = [];
  session.grading = false;
  session.lastAnswer = null;
  session.listening = word && !word.reviewContent ? createListening(word) : null;
  const completed = session.currentIndex >= session.topicIds.length;
  session.stage = completed ? 'completed' : 'basic';

  if (!completed && word?.reviewContent) {
    session.stage = 'spelling';
  }

  session.status = completed ? 'completed' : word ? 'learning' : 'preparing';
}

export function currentWord(session: StudySession): PreparedWord {
  const word = session.words[session.currentIndex];

  if (!word || session.status !== 'learning') {
    throw new RequestError(409, '当前没有可作答的单词，请重新加载');
  }

  return word;
}

export function validateAnswers(word: PreparedWord, answers: Record<string, string>): void {
  const exercises = translationExercises(word);

  if (Object.keys(answers).length !== exercises.length || exercises.some((item) => !answers[item.collocationId]?.trim())) {
    throw new RequestError(400, '请填写全部翻译句子后一起提交');
  }
}

export function hasCompleteClozeResults(session: StudySession): boolean {
  const exercises = session.words[session.currentIndex]?.reviewContent?.clozeExercises;

  return Boolean(exercises?.length && session.clozeGrades.length === exercises.length && exercises.every((exercise) =>
    session.clozeAnswers[exercise.collocationId]?.length === exercise.answers.length &&
    session.clozeAnswers[exercise.collocationId]?.every((answer) => answer.trim()) &&
    session.clozeGrades.some((grade) => grade.collocationId === exercise.collocationId),
  ));
}

export function recoverLegacyReviewStage(session: StudySession): boolean {
  const exercises = session.words[session.currentIndex]?.reviewContent?.clozeExercises;

  if (!exercises) {
    return false;
  }

  const retiredStage = ['review_usage', 'translation', 'feedback'].includes(session.stage);

  if (!retiredStage && !Object.keys(session.translations).length && !session.grades.length && !session.translationHints.length) {
    return false;
  }

  if (retiredStage) {
    session.stage = hasCompleteClozeResults(session) ? 'cloze_feedback' : 'cloze';
    session.collocationIndex = 0;
    session.lastAnswer = null;
  }

  session.translations = {};
  session.grades = [];
  session.translationHints = [];

  if (retiredStage && session.stage === 'cloze') {
    session.clozeGrades = [];
    session.clozeAnswers = Object.fromEntries(exercises.map((exercise) => [
      exercise.collocationId, exercise.answers.map((_, index) => session.clozeAnswers[exercise.collocationId]?.[index] ?? ''),
    ]));
  }

  return true;
}

export function applyStudyAction(session: StudySession, action: StudyAction): { errors: number; completedTopicId: number | null } {
  const word = currentWord(session);
  let errors = 0;
  let completedTopicId: number | null = null;
  const invalid = () => new RequestError(409, '学习阶段已变化，请重新加载');
  const finishWord = () => {
    completedTopicId = word.topicId;
    session.currentIndex++;
    initializeWord(session);
  };

  if (session.grading) {
    throw new RequestError(409, '正在批改，请稍候');
  }

  if (word.reviewContent && !['spelling', 'cloze', 'cloze_feedback'].includes(session.stage)) {
    throw invalid();
  }

  switch (action.type) {
    case 'save_draft': {
      if (!['spelling', 'translation', 'feedback', 'cloze'].includes(session.stage)) {
        throw invalid();
      }

      const ids = new Set(translationExercises(word).map((item) => item.collocationId));

      if (Object.keys(action.translations).some((id) => !ids.has(id))) {
        throw new RequestError(400, '翻译题目不匹配');
      }

      if (session.stage === 'cloze') {
        const exercises = word.reviewContent?.clozeExercises ?? [];
        const answers = action.clozeAnswers ?? {};

        if (Object.keys(answers).some((id) => !exercises.some((item) => item.collocationId === id)) ||
          exercises.some((item) => answers[item.collocationId]?.length !== item.answers.length)) {
          throw new RequestError(400, '填空题目不匹配');
        }

        session.clozeAnswers = answers;
      } else if (session.stage === 'spelling') {
        session.spelling = action.spelling;
      } else {
        const changed = translationExercises(word).some(
          (item) => (action.translations[item.collocationId] ?? '') !== session.translations[item.collocationId],
        );
        session.translations = Object.fromEntries(
          translationExercises(word).map((item) => [item.collocationId, action.translations[item.collocationId] ?? '']),
        );

        if (changed) {
          session.grades = [];
          session.stage = 'translation';
        }
      }

      session.lastAnswer = null;
      break;
    }
    case 'hint': {
      if (session.stage === 'spelling') {
        session.spellingHint = true;
        session.spelling = session.spellingMask;
        session.lastAnswer = null;
      } else if (
        ['translation', 'feedback'].includes(session.stage) &&
        translationExercises(word).some((item) => item.collocationId === action.collocationId)
      ) {
        if (action.collocationId && !session.translationHints.includes(action.collocationId)) {
          session.translationHints.push(action.collocationId);
        }
      } else {
        throw invalid();
      }

      break;
    }
    case 'previous': {
      if (session.stage !== 'collocations' || session.collocationIndex === 0) {
        throw invalid();
      }

      session.collocationIndex--;
      session.lastAnswer = null;
      break;
    }
    case 'next': {
      if (session.stage === 'basic') {
        session.stage = 'collocations';
      } else if (session.stage === 'cloze_feedback') {
        if (!hasCompleteClozeResults(session)) {
          throw invalid();
        }

        finishWord();
      } else if (session.stage === 'collocations') {
        session.collocationIndex++;

        if (session.collocationIndex >= word.aiContent.collocations.length) {
          session.stage = 'spelling';
        }
      } else if (session.stage === 'feedback' && session.grades.length === translationExercises(word).length) {
        session.stage = 'listening';
      } else {
        throw invalid();
      }

      session.lastAnswer = null;
      break;
    }
    case 'spell': {
      if (session.stage !== 'spelling' || (!word.details.audioUs && !word.details.audioUk)) {
        throw invalid();
      }

      if (action.answer.trim().toLowerCase() === word.details.word.trim().toLowerCase()) {
        if (session.spellingHint) {
          session.lastAnswer = 'correct';
        } else {
          session.stage = word.reviewContent ? 'cloze' : 'translation';
          session.lastAnswer = null;
        }
      } else {
        errors++;
        session.lastAnswer = 'incorrect';
      }

      session.spelling = '';
      session.spellingHint = false;
      break;
    }
    case 'listen': {
      if (session.stage !== 'listening' || !session.listening?.options.some((item) => item.topicId === action.topicId)) {
        throw invalid();
      }

      if (action.topicId === word.topicId) {
        finishWord();
      } else {
        errors++;
        session.lastAnswer = 'incorrect';
      }

      break;
    }
    case 'skip': {
      if (session.stage !== 'spelling' && session.stage !== 'listening') {
        throw invalid();
      }

      const missing = session.stage === 'spelling' ? !word.details.audioUs && !word.details.audioUk : !session.listening;

      if (!missing && action.reason !== 'playback_error') {
        throw new RequestError(400, '当前环节资料可用，请完成作答');
      }

      session.skips.push({ topicId: word.topicId, stage: session.stage, reason: action.reason });

      if (session.stage === 'spelling') {
        session.stage = word.reviewContent ? 'cloze' : 'translation';
      } else {
        finishWord();
      }

      break;
    }
  }

  return { errors, completedTopicId };
}
