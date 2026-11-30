import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { RequestError } from './request-error.js';
import type { AiContent, WordDetails } from './word-content.js';
import { createStudySessionRepository } from './study-session-repository.js';
import { createStudySummaryRepository } from './study-summary-repository.js';

const profileRow = z.object({
  bookId: z.number().int().positive(),
  bookIntroduction: z.string().nullable(),
  learningRoute: z.string().nullable(),
  wordOrder: z
    .string()
    .nullable()
    .transform((value) => (value === null ? null : z.array(z.number().int().positive()).parse(JSON.parse(value)))),
  bookRevision: z.number().int().nonnegative(),
  dailyNew: z.number().int().nonnegative(),
  dailyReview: z.number().int().nonnegative(),
});

export type Profile = z.infer<typeof profileRow>;
export type PreparationSnapshot = Pick<Profile, 'bookId' | 'bookRevision' | 'wordOrder' | 'dailyNew' | 'dailyReview'>;

export function openProfileRepository(filename: string) {
  if (filename !== ':memory:') {
    mkdirSync(dirname(filename), { recursive: true });
  }

  const database = new DatabaseSync(filename);
  database.exec(`
    PRAGMA busy_timeout = 3000;

    CREATE TABLE IF NOT EXISTS user_agent_profile (
      user_id INTEGER PRIMARY KEY,
      book_id INTEGER NOT NULL CHECK (book_id > 0),
      book_introduction TEXT,
      learning_route TEXT,
      word_order TEXT,
      book_revision INTEGER NOT NULL DEFAULT 1,
      daily_new INTEGER NOT NULL DEFAULT 10 CHECK (daily_new >= 0),
      daily_review INTEGER NOT NULL DEFAULT 5 CHECK (daily_review >= 0),
      last_learning_date TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS user_agent_word_learning (
      user_id INTEGER NOT NULL,
      book_id INTEGER NOT NULL,
      topic_id INTEGER NOT NULL,
      word TEXT NOT NULL,
      learning_count INTEGER NOT NULL DEFAULT 0 CHECK (learning_count >= 0),
      error_count INTEGER NOT NULL DEFAULT 0 CHECK (error_count >= 0),
      word_details TEXT,
      last_ai_content TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, book_id, topic_id)
    ) STRICT;
  `);

  // CREATE TABLE does not add columns to an existing installation.
  const columns = new Set(
    database
      .prepare('PRAGMA table_info(user_agent_profile)')
      .all()
      .map((column) => column.name),
  );

  for (const [name, definition] of [
    ['book_introduction', 'TEXT'],
    ['learning_route', 'TEXT'],
    ['word_order', 'TEXT'],
    ['book_revision', 'INTEGER NOT NULL DEFAULT 1'],
    ['daily_new', 'INTEGER NOT NULL DEFAULT 10 CHECK (daily_new >= 0)'],
    ['daily_review', 'INTEGER NOT NULL DEFAULT 5 CHECK (daily_review >= 0)'],
  ]) {
    if (!columns.has(name)) {
      database.exec(`ALTER TABLE user_agent_profile ADD COLUMN ${name} ${definition}`);
    }
  }

  const select = database.prepare(`
    SELECT book_id AS bookId, book_introduction AS bookIntroduction, learning_route AS learningRoute,
      word_order AS wordOrder, book_revision AS bookRevision, daily_new AS dailyNew, daily_review AS dailyReview
    FROM user_agent_profile WHERE user_id = ?
  `);

  const upsert = database.prepare(`
    INSERT INTO user_agent_profile (user_id, book_id, book_introduction, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (user_id) DO UPDATE SET
      book_id = excluded.book_id,
      book_introduction = excluded.book_introduction,
      learning_route = NULL,
      word_order = NULL,
      book_revision = user_agent_profile.book_revision + 1,
      updated_at = excluded.updated_at
    WHERE user_agent_profile.book_id <> excluded.book_id
  `);

  const saveRoute = database.prepare(`
    UPDATE user_agent_profile SET learning_route = ?, word_order = ?, updated_at = ?
    WHERE user_id = ? AND book_id = ? AND book_revision = ?
  `);
  const summaries = createStudySummaryRepository(database);
  const sessions = createStudySessionRepository(database, { onCompleted: summaries.recordCompleted });

  function assertCurrent(userId: number, snapshot: PreparationSnapshot): void {
    sessions.assertBook(userId, snapshot.bookId, snapshot.bookRevision);
  }

  function writePrepared(userId: number, snapshot: PreparationSnapshot, write: () => void): void {
    database.exec('BEGIN IMMEDIATE');

    try {
      assertCurrent(userId, snapshot);
      write();
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
  }

  return {
    sessions,
    summaries,
    assertPreparationCurrent: assertCurrent,

    learnedCount(userId: number, bookId: number): number {
      return z
        .number()
        .int()
        .nonnegative()
        .parse(
          database
            .prepare('SELECT COUNT(*) AS count FROM user_agent_word_learning WHERE user_id = ? AND book_id = ? AND learning_count > 0')
            .get(userId, bookId)?.count,
        );
    },

    savePlan(userId: number, dailyNew: number, dailyReview: number): Profile {
      const result = database
        .prepare(
          `
        UPDATE user_agent_profile SET daily_new = ?, daily_review = ?, updated_at = ? WHERE user_id = ?
      `,
        )
        .run(dailyNew, dailyReview, new Date().toISOString(), userId);

      if (result.changes !== 1) {
        throw new RequestError(409, '请先选择学习词书');
      }

      return profileRow.parse(select.get(userId));
    },

    learnedTopicIds(userId: number, bookId: number): Set<number> {
      const rows = database
        .prepare(
          `
        SELECT topic_id FROM user_agent_word_learning WHERE user_id = ? AND book_id = ? AND learning_count > 0
      `,
        )
        .all(userId, bookId);

      return new Set(rows.map((row) => z.number().int().positive().parse(row.topic_id)));
    },

    findWord(userId: number, bookId: number, topicId: number) {
      const row = database
        .prepare(
          `
        SELECT word_details AS details, last_ai_content AS ai FROM user_agent_word_learning
        WHERE user_id = ? AND book_id = ? AND topic_id = ?
      `,
        )
        .get(userId, bookId, topicId);
      const parseJson = (value: unknown): unknown => {
        try {
          return typeof value === 'string' ? JSON.parse(value) : null;
        } catch {
          return null;
        }
      };

      return { details: parseJson(row?.details), ai: parseJson(row?.ai) };
    },

    saveWordDetails(userId: number, snapshot: PreparationSnapshot, details: WordDetails): void {
      writePrepared(userId, snapshot, () => {
        const now = new Date().toISOString();
        const old = database
          .prepare('SELECT word_details FROM user_agent_word_learning WHERE user_id = ? AND book_id = ? AND topic_id = ?')
          .get(userId, snapshot.bookId, details.topicId);
        const source = (value: unknown): string => {
          const parsed = z.object({ topicKey: z.unknown(), word: z.string(), meanings: z.unknown() }).safeParse(value);

          return parsed.success ? JSON.stringify(parsed.data) : '';
        };
        let previousSource = '';

        try {
          previousSource = source(typeof old?.word_details === 'string' ? JSON.parse(old.word_details) : null);
        } catch {
          previousSource = '';
        }

        const keepAi = previousSource === source(details);
        database
          .prepare(
            `
          INSERT INTO user_agent_word_learning (user_id, book_id, topic_id, word, word_details, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (user_id, book_id, topic_id) DO UPDATE SET
            last_ai_content = CASE WHEN ?
              THEN user_agent_word_learning.last_ai_content ELSE NULL END,
            word = excluded.word, word_details = excluded.word_details, updated_at = excluded.updated_at
        `,
          )
          .run(userId, snapshot.bookId, details.topicId, details.word, JSON.stringify(details), now, now, keepAi ? 1 : 0);
      });
    },

    saveWordAi(userId: number, snapshot: PreparationSnapshot, topicId: number, content: AiContent): void {
      writePrepared(userId, snapshot, () => {
        const result = database
          .prepare(
            `
          UPDATE user_agent_word_learning SET last_ai_content = ?, updated_at = ?
          WHERE user_id = ? AND book_id = ? AND topic_id = ?
        `,
          )
          .run(JSON.stringify({ version: 2, content }), new Date().toISOString(), userId, snapshot.bookId, topicId);

        if (result.changes !== 1) {
          throw new RequestError(409, '单词准备记录已变化，请重新准备');
        }
      });
    },

    find(userId: number): Profile | null {
      const row = select.get(userId);

      return row ? profileRow.parse(row) : null;
    },

    selectBook(userId: number, bookId: number, introduction: string | null): Profile {
      const now = new Date().toISOString();
      database.exec('BEGIN IMMEDIATE');

      try {
        upsert.run(userId, bookId, introduction, now, now);
        const profile = profileRow.parse(select.get(userId));
        database.exec('COMMIT');

        return profile;
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },

    saveLearningRoute(userId: number, bookId: number, bookRevision: number, rationale: string, topicIds: number[]): Profile {
      const result = saveRoute.run(rationale, JSON.stringify(topicIds), new Date().toISOString(), userId, bookId, bookRevision);

      if (result.changes !== 1) {
        throw new RequestError(409, '词书已更换，请为当前词书重新规划');
      }

      return profileRow.parse(select.get(userId));
    },

    close() {
      database.close();
    },
  };
}

export type ProfileRepository = ReturnType<typeof openProfileRepository>;
