import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { PreparationSnapshot } from './profile-repository.js';
import { RequestError } from './request-error.js';
import { applyStudyAction, currentWord, initializeWord, sessionSchema, validateAnswers } from './study-session.js';
import type { GradeCommand, StudyAction, StudySession } from './study-session.js';
import type { PreparedWord } from './word-content.js';
import { normalizeTranslationErrorSpans, translationGradesSchema } from './translation-grader.js';

export function createStudySessionRepository(
  database: DatabaseSync,
  options: { onCompleted?: (session: StudySession, completedAt: string) => void } = {},
) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS user_agent_study_session (
      id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, book_id INTEGER NOT NULL,
      status TEXT NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS active_study_session ON user_agent_study_session(user_id, book_id) WHERE status <> 'completed';
    CREATE TABLE IF NOT EXISTS user_agent_study_action (
      session_id TEXT NOT NULL, action_id TEXT NOT NULL, request_json TEXT NOT NULL,
      status TEXT NOT NULL, result_json TEXT, PRIMARY KEY (session_id, action_id)
    ) STRICT;
  `);

  function transaction<T>(work: () => T): T {
    database.exec('BEGIN IMMEDIATE');

    try {
      const value = work();
      database.exec('COMMIT');

      return value;
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
  }

  function decode(value: unknown): StudySession | null {
    return typeof value === 'string' ? sessionSchema.parse(JSON.parse(value)) : null;
  }

  function persist(session: StudySession, updatedAt = new Date().toISOString()): void {
    database
      .prepare('UPDATE user_agent_study_session SET status = ?, state = ?, updated_at = ? WHERE id = ?')
      .run(session.status, JSON.stringify(session), updatedAt, session.id);
  }

  // A previous process cannot still deliver these results after restart.
  transaction(() => {
    for (const row of database.prepare("SELECT state FROM user_agent_study_session WHERE status <> 'completed'").all()) {
      const session = decode(row.state);

      if (session?.grading) {
        session.grading = false;
        session.revision++;
        persist(session);
      }
    }

    database.prepare("UPDATE user_agent_study_action SET status = 'failed' WHERE status = 'pending'").run();
  });

  function assertBook(userId: number, bookId: number, bookRevision: number): void {
    const profile = database.prepare('SELECT book_id, book_revision FROM user_agent_profile WHERE user_id = ?').get(userId);

    if (!profile || profile.book_id !== bookId || profile.book_revision !== bookRevision) {
      throw new RequestError(409, '词书已变化，请重新加载');
    }
  }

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

  function receipt(command: StudyAction | GradeCommand, current: StudySession): StudySession | null {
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

  function assertVersion(session: StudySession, command: StudyAction | GradeCommand): void {
    if (session.revision !== command.expectedRevision) {
      throw new RequestError(409, '其他页面已更新学习进度，请重新加载');
    }
  }

  function record(command: StudyAction | GradeCommand, session: StudySession, status: 'pending' | 'complete'): void {
    database
      .prepare('INSERT INTO user_agent_study_action (session_id, action_id, request_json, status, result_json) VALUES (?, ?, ?, ?, ?)')
      .run(
        session.id,
        command.actionId,
        JSON.stringify(command),
        status,
        status === 'complete' ? JSON.stringify({ ...session, words: [] }) : null,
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
        const topicIds = [...new Set(snapshot.wordOrder ?? [])].filter((id) => !learned.has(id)).slice(0, snapshot.dailyNew);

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
        record(command, session, 'complete');

        if (session.status === 'completed') {
          options.onCompleted?.(session, updatedAt);
        }

        return session;
      });
    },

    beginGrade(userId: number, command: GradeCommand): { replay: boolean; session: StudySession } {
      return transaction(() => {
        const session = owned(userId, command.sessionId);
        assertBook(userId, session.bookId, command.bookRevision);
        const replay = receipt(command, session);

        if (replay) {
          return { replay: true, session: replay };
        }

        assertVersion(session, command);
        const word = currentWord(session);

        if (session.grading || !['translation', 'feedback'].includes(session.stage)) {
          throw new RequestError(409, '当前无法提交翻译，请重新加载');
        }

        validateAnswers(word, command.answers);
        session.translations = command.answers;
        session.grades = [];
        session.stage = 'translation';
        session.grading = true;
        session.revision++;
        session.lastActionId = command.actionId;
        persist(session);
        record(command, session, 'pending');

        return { replay: false, session };
      });
    },

    finishGrade(userId: number, command: GradeCommand, revision: number, output: unknown): StudySession {
      return transaction(() => {
        const session = owned(userId, command.sessionId);
        assertBook(userId, session.bookId, command.bookRevision);
        const parsed = translationGradesSchema.safeParse(output);
        const word = currentWord(session);
        const ids = new Set(word.aiContent.exercises.map((item) => item.collocationId));

        if (
          !parsed.success ||
          parsed.data.results.length !== ids.size ||
          new Set(parsed.data.results.map((item) => item.collocationId)).size !== ids.size ||
          parsed.data.results.some((item) => !ids.has(item.collocationId))
        ) {
          throw new RequestError(502, 'AI 批改内容缺失、重复或格式无效，请重试');
        }

        if (!session.grading || session.revision !== revision) {
          throw new RequestError(409, '批改进度已变化，请重新加载');
        }

        session.grades = word.aiContent.exercises.flatMap((exercise) =>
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
          .run(JSON.stringify({ ...session, words: [] }), session.id, command.actionId);

        return session;
      });
    },

    cancelGrade(userId: number, command: GradeCommand): void {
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
