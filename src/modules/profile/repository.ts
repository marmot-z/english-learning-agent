import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { RequestError } from '../../shared/request-error.js';
import type { Profile } from './types.js';
import { inTransaction } from '../../infrastructure/database/transaction.js';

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

export function createProfileRepository(database: DatabaseSync) {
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

  function assertBook(userId: number, bookId: number, bookRevision: number): void {
    const profile = database.prepare('SELECT book_id, book_revision FROM user_agent_profile WHERE user_id = ?').get(userId);

    if (!profile || profile.book_id !== bookId || profile.book_revision !== bookRevision) {
      throw new RequestError(409, '词书已变化，请重新加载');
    }
  }

  return {
    assertBook,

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

    find(userId: number): Profile | null {
      const row = select.get(userId);

      return row ? profileRow.parse(row) : null;
    },

    selectBook(userId: number, bookId: number, introduction: string | null): Profile {
      const now = new Date().toISOString();

      return inTransaction(database, () => {
        upsert.run(userId, bookId, introduction, now, now);

        return profileRow.parse(select.get(userId));
      });
    },
    saveLearningRoute(userId: number, bookId: number, bookRevision: number, rationale: string, topicIds: number[]): Profile {
      const result = saveRoute.run(rationale, JSON.stringify(topicIds), new Date().toISOString(), userId, bookId, bookRevision);

      if (result.changes !== 1) {
        throw new RequestError(409, '词书已更换，请为当前词书重新规划');
      }

      return profileRow.parse(select.get(userId));
    },

  };
}

export type ProfileRepository = ReturnType<typeof createProfileRepository>;
