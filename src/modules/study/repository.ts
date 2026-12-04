import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { PreparationSnapshot } from '../profile/types.js';
import type { ProfileRepository } from '../profile/repository.js';
import { inTransaction } from '../../infrastructure/database/transaction.js';
import { RequestError } from '../../shared/request-error.js';
import {
  applyStudyAction, currentWord, initializeWord, isClozeCommand, recoverLegacyReviewStage, sessionSchema, validateAnswers,
} from './session.js';
import type { GradingCommand, StudyAction, StudySession } from './session.js';
import { cachedAiSchema, translationExercises } from '../words/content.js';
import type { PreparedWord } from '../words/content.js';
import { clozeGradesSchema } from './cloze.js';
import { normalizeTranslationErrorSpans, translationGradesSchema } from './translation.js';

export function createStudySessionRepository(
  database: DatabaseSync,
  options: {
    assertBook: ProfileRepository['assertBook'];
    onCompleted?: (session: StudySession, completedAt: string) => void;
  },
) {
  const transaction = <T>(work: () => T): T => inTransaction(database, work);

  function decode(value: unknown): StudySession | null {
    return typeof value === 'string' ? sessionSchema.parse(JSON.parse(value)) : null;
  }

  function persist(session: StudySession, updatedAt = new Date().toISOString()): void {
    database
      .prepare('UPDATE user_agent_study_session SET status = ?, state = ?, updated_at = ? WHERE id = ?')
      .run(session.status, JSON.stringify(session), updatedAt, session.id);
  }

  const assertBook = options.assertBook;

  function active(userId: number, bookId: number): StudySession | null {
    return decode(
      database
        .prepare("SELECT state FROM user_agent_study_session WHERE user_id = ? AND book_id = ? AND status <> 'completed'")
        .get(userId, bookId)?.state,
    );
  }

  function owned(userId: number, id: string): StudySession {
    const session = decode(
      database.prepare('SELECT state FROM user_agent_study_session WHERE id = ? AND user_id = ?').get(id, userId)?.state,
    );

    if (!session) {
      throw new RequestError(404, '学习批次不存在');
    }

    return session;
  }

  function receipt(command: StudyAction | GradingCommand, current: StudySession): StudySession | null {
    const row = database
      .prepare('SELECT request_json, status, result_json FROM user_agent_study_action WHERE session_id = ? AND action_id = ?')
      .get(command.sessionId, command.actionId);

    if (!row) {
      return null;
    }

    if (row.request_json !== JSON.stringify(command)) {
      throw new RequestError(409, '提交标识已被使用，请重新加载');
    }

    if (row.status !== 'complete') {
      throw new RequestError(409, row.status === 'pending' ? '正在批改，请稍候' : '上次提交已中断，请重新提交');
    }

    const result = decode(row.result_json);

    if (result) {
      // Prepared content is immutable, so action receipts need only mutable state.
      result.words = result.status === 'preparing' ? current.words.slice(0, result.currentIndex) : current.words;
    }

    return result;
  }

  function assertVersion(session: StudySession, command: StudyAction | GradingCommand): void {
    if (session.revision !== command.expectedRevision) {
      throw new RequestError(409, '其他页面已更新学习进度，请重新加载');
    }
  }

  function record(
    command: StudyAction | GradingCommand, session: StudySession, status: 'pending' | 'complete', actionTopicId: number,
  ): void {
    database
      .prepare('INSERT INTO user_agent_study_action (session_id, action_id, request_json, status, result_json) VALUES (?, ?, ?, ?, ?)')
      .run(
        session.id,
        command.actionId,
        JSON.stringify(command),
        status,
        status === 'complete' ? JSON.stringify({ ...session, words: [], actionTopicId }) : null,
      );
  }

  function addErrors(userId: number, bookId: number, topicId: number, count: number): void {
    if (count) {
      database
        .prepare(
          'UPDATE user_agent_word_learning SET error_count = error_count + ?, updated_at = ? WHERE user_id = ? AND book_id = ? AND topic_id = ?',
        )
        .run(count, new Date().toISOString(), userId, bookId, topicId);
    }
  }

  return {
    recoverInterrupted(): void {
      // A previous process cannot still deliver these results after restart.
      transaction(() => {
        for (const row of database.prepare("SELECT state FROM user_agent_study_session WHERE status <> 'completed'").all()) {
          const session = decode(row.state);

          if (!session) {
            continue;
          }

          const interrupted = session.grading;
          session.grading = false;
          const migrated = recoverLegacyReviewStage(session);

          if (interrupted || migrated) {
            session.revision++;
            persist(session);
          }
        }

        database.prepare("UPDATE user_agent_study_action SET status = 'failed' WHERE status = 'pending'").run();
      });
    },

    assertBook,
    active,

    current(userId: number, bookId: number): StudySession | null {
      return (
        active(userId, bookId) ??
        decode(
          database
            .prepare(
              "SELECT state FROM user_agent_study_session WHERE user_id = ? AND book_id = ? AND status = 'completed' ORDER BY updated_at DESC LIMIT 1",
            )
            .get(userId, bookId)?.state,
        )
      );
    },

    summary(userId: number, bookId: number) {
      const session = active(userId, bookId);

      return session ? { id: session.id, status: session.status, completed: session.currentIndex, total: session.topicIds.length } : null;
    },

    start(userId: number, snapshot: PreparationSnapshot): StudySession | null {
      return transaction(() => {
        assertBook(userId, snapshot.bookId, snapshot.bookRevision);
        const previous = active(userId, snapshot.bookId);

        if (previous) {
          return previous;
        }

        const learned = new Set(
          database
            .prepare('SELECT topic_id FROM user_agent_word_learning WHERE user_id = ? AND book_id = ? AND learning_count > 0')
            .all(userId, snapshot.bookId)
            .map((row) => row.topic_id),
        );
        const newTopicIds = [...new Set(snapshot.wordOrder ?? [])].filter((id) => !learned.has(id)).slice(0, snapshot.dailyNew);
        const today = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
        const cutoff = new Date(`${today}T00:00:00+08:00`).toISOString();
        const reviewTopicIds: number[] = [];

        if (snapshot.dailyReview > 0) {
          const candidates = database.prepare(`SELECT topic_id, last_ai_content FROM user_agent_word_learning
            WHERE user_id = ? AND book_id = ? AND learning_count > 0 AND updated_at < ?
            ORDER BY updated_at ASC, topic_id ASC`).all(userId, snapshot.bookId, cutoff);

          for (const row of candidates) {
            try {
              const source: unknown = typeof row.last_ai_content === 'string' ? JSON.parse(row.last_ai_content) : null;

              if (cachedAiSchema.safeParse(source).success && typeof row.topic_id === 'number') {
                reviewTopicIds.push(row.topic_id);
              }
            } catch {
              // Invalid historical content cannot provide the original collocations.
            }

            if (reviewTopicIds.length >= snapshot.dailyReview) {
              break;
            }
          }
        }

        const topicIds = [...reviewTopicIds, ...newTopicIds];

        if (!topicIds.length) {
          return null;
        }

        const session: StudySession = {
          id: randomUUID(),
          userId,
          bookId: snapshot.bookId,
          revision: 0,
          lastActionId: null,
          status: 'preparing',
          topicIds,
          reviewTopicIds,
          clozeAnswers: {},
          clozeGrades: [],
          words: [],
          currentIndex: 0,
          stage: 'basic',
          collocationIndex: 0,
          spelling: '',
          translations: {},
          spellingHint: false,
          translationHints: [],
          spellingMask: '',
          grades: [],
          grading: false,
          lastAnswer: null,
          listening: null,
          skips: [],
        };
        const now = new Date().toISOString();
        database
          .prepare('INSERT INTO user_agent_study_session VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(session.id, userId, snapshot.bookId, session.status, JSON.stringify(session), now, now);

        return session;
      });
    },

    ready(userId: number, snapshot: PreparationSnapshot, sessionId: string, words: PreparedWord[]): StudySession {
      return transaction(() => {
        assertBook(userId, snapshot.bookId, snapshot.bookRevision);
        const session = owned(userId, sessionId);

        if (
          session.status !== 'preparing' ||
          !words.length ||
          JSON.stringify(words.map((word) => word.topicId)) !== JSON.stringify(session.topicIds.slice(0, words.length))
        ) {
          throw new RequestError(409, '准备批次已变化，请重新加载');
        }

        session.words = words;
        initializeWord(session);
        session.revision++;
        persist(session);

        return session;
      });
    },

    preparationTarget(userId: number, bookRevision: number, sessionId: string, topicId: number): StudySession {
      const session = owned(userId, sessionId);
      assertBook(userId, session.bookId, bookRevision);
      const index = session.topicIds.indexOf(topicId);

      if (session.status === 'completed' || index < session.currentIndex || index > session.currentIndex + 1 || index < 0) {
        throw new RequestError(409, '只能准备当前单词或下一个单词，请重新加载');
      }

      if (index > session.words.length) {
        throw new RequestError(409, '请先准备当前单词');
      }

      return session;
    },

    savePreparedWord(userId: number, snapshot: PreparationSnapshot, sessionId: string, word: PreparedWord): StudySession {
      return transaction(() => {
        assertBook(userId, snapshot.bookId, snapshot.bookRevision);
        const session = owned(userId, sessionId);
        const index = session.topicIds.indexOf(word.topicId);

        if (index < 0 || index > session.words.length || session.status === 'completed') {
          throw new RequestError(409, '准备批次已变化，请重新加载');
        }

        if (session.words[index]) {
          return session;
        }

        // Merge into the latest state so background preparation never overwrites answers or grading.
        session.words.push(word);

        if (session.status === 'preparing' && session.currentIndex === index) {
          initializeWord(session);
          session.revision++;
        }

        persist(session);

        return session;
      });
    },

    action(userId: number, command: StudyAction): StudySession {
      return transaction(() => {
        const session = owned(userId, command.sessionId);
        assertBook(userId, session.bookId, command.bookRevision);
        const replay = receipt(command, session);

        if (replay) {
          return replay;
        }

        assertVersion(session, command);
        const topicId = currentWord(session).topicId;
        const { errors, completedTopicId } = applyStudyAction(session, command);
        addErrors(userId, session.bookId, topicId, errors);

        if (completedTopicId !== null) {
          const now = new Date().toISOString();
          database
            .prepare(
              'UPDATE user_agent_word_learning SET learning_count = learning_count + 1, updated_at = ? WHERE user_id = ? AND book_id = ? AND topic_id = ?',
            )
            .run(now, userId, session.bookId, completedTopicId);
          const day = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Asia/Shanghai',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
          }).format(new Date());
          database.prepare('UPDATE user_agent_profile SET last_learning_date = ?, updated_at = ? WHERE user_id = ?').run(day, now, userId);
        }

        session.revision++;
        session.lastActionId = command.actionId;
        const updatedAt = new Date().toISOString();
        persist(session, updatedAt);
        record(command, session, 'complete', topicId);

        if (session.status === 'completed') {
          options.onCompleted?.(session, updatedAt);
        }

        return session;
      });
    },

    beginGrade(userId: number, command: GradingCommand): { replay: boolean; session: StudySession } {
      return transaction(() => {
        const session = owned(userId, command.sessionId);
        assertBook(userId, session.bookId, command.bookRevision);
        const replay = receipt(command, session);

        if (replay) {
          return { replay: true, session: replay };
        }

        assertVersion(session, command);
        const word = currentWord(session);

        if (isClozeCommand(command)) {
          const exercises = word.reviewContent?.clozeExercises;

          if (session.grading || session.stage !== 'cloze' || !exercises) {
            throw new RequestError(409, '当前无法提交填空，请重新加载');
          }

          if (Object.keys(command.answers).length !== exercises.length || exercises.some((item) =>
            command.answers[item.collocationId]?.length !== item.answers.length ||
            command.answers[item.collocationId]?.some((answer) => !answer.trim()))) {
            throw new RequestError(400, '请填写全部空位后一起提交');
          }

          session.clozeAnswers = command.answers;
          session.clozeGrades = [];
        } else {
          if (session.grading || word.reviewContent || !['translation', 'feedback'].includes(session.stage)) {
            throw new RequestError(409, '当前无法提交翻译，请重新加载');
          }

          validateAnswers(word, command.answers);
          session.translations = command.answers;
          session.grades = [];
          session.stage = 'translation';
        }

        session.grading = true;
        session.revision++;
        session.lastActionId = command.actionId;
        persist(session);
        record(command, session, 'pending', word.topicId);

        return { replay: false, session };
      });
    },

    finishGrade(userId: number, command: GradingCommand, revision: number, output: unknown): StudySession {
      return transaction(() => {
        const session = owned(userId, command.sessionId);
        assertBook(userId, session.bookId, command.bookRevision);

        if (isClozeCommand(command)) {
          const parsed = clozeGradesSchema.safeParse(output);
          const word = currentWord(session);
          const exercises = word.reviewContent?.clozeExercises ?? [];
          const ids = new Set(exercises.map((item) => item.collocationId));

          if (!parsed.success || parsed.data.results.length !== ids.size ||
            new Set(parsed.data.results.map((item) => item.collocationId)).size !== ids.size ||
            parsed.data.results.some((item) => !ids.has(item.collocationId) || (!item.correct && !item.feedback.trim()))) {
            throw new RequestError(502, '填空校验结果缺失、重复或格式无效，请重试');
          }

          if (!session.grading || session.stage !== 'cloze' || session.revision !== revision) {
            throw new RequestError(409, '批改进度已变化，请重新加载');
          }

          session.clozeGrades = exercises.flatMap((exercise) => parsed.data.results
            .filter((item) => item.collocationId === exercise.collocationId)
            .map((item) => ({ ...item, feedback: item.correct ? '' : item.feedback })));
          addErrors(userId, session.bookId, word.topicId, session.clozeGrades.filter((item) => !item.correct).length);
          session.grading = false;
          session.stage = 'cloze_feedback';
          session.revision++;
          persist(session);
          database.prepare(`UPDATE user_agent_study_action SET status = 'complete', result_json = ?
            WHERE session_id = ? AND action_id = ? AND status = 'pending'`)
            .run(JSON.stringify({ ...session, words: [], actionTopicId: word.topicId }), session.id, command.actionId);

          return session;
        }

        const parsed = translationGradesSchema.safeParse(output);
        const word = currentWord(session);
        const ids = new Set(translationExercises(word).map((item) => item.collocationId));

        if (
          !parsed.success ||
          parsed.data.results.length !== ids.size ||
          new Set(parsed.data.results.map((item) => item.collocationId)).size !== ids.size ||
          parsed.data.results.some((item) => !ids.has(item.collocationId))
        ) {
          throw new RequestError(502, 'AI 批改内容缺失、重复或格式无效，请重试');
        }

        if (word.reviewContent || !session.grading || session.revision !== revision) {
          throw new RequestError(409, '批改进度已变化，请重新加载');
        }

        session.grades = translationExercises(word).flatMap((exercise) =>
          parsed.data.results.filter((item) => item.collocationId === exercise.collocationId).map((item) => ({
            ...item,
            errorSpans: item.grade === 'perfect' ? [] :
              normalizeTranslationErrorSpans(session.translations[item.collocationId] ?? '', item.errorSpans),
          })),
        );
        addErrors(
          userId,
          session.bookId,
          word.topicId,
          session.grades.filter((item) => ['pattern_only', 'incorrect'].includes(item.grade)).length,
        );
        session.grading = false;
        session.stage = 'feedback';
        session.revision++;
        persist(session);
        database
          .prepare(
            "UPDATE user_agent_study_action SET status = 'complete', result_json = ? WHERE session_id = ? AND action_id = ? AND status = 'pending'",
          )
          .run(JSON.stringify({ ...session, words: [], actionTopicId: word.topicId }), session.id, command.actionId);

        return session;
      });
    },

    cancelGrade(userId: number, command: GradingCommand): void {
      transaction(() => {
        const row = database
          .prepare('SELECT status FROM user_agent_study_action WHERE session_id = ? AND action_id = ?')
          .get(command.sessionId, command.actionId);

        if (row?.status !== 'pending') {
          return;
        }

        const session = owned(userId, command.sessionId);
        session.grading = false;
        session.revision++;
        persist(session);
        database
          .prepare("UPDATE user_agent_study_action SET status = 'failed' WHERE session_id = ? AND action_id = ?")
          .run(session.id, command.actionId);
      });
    },
  };
}

export type StudySessionRepository = ReturnType<typeof createStudySessionRepository>;
