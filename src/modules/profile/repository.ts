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
    SELECT p.book_id AS bookId, COALESCE(b.book_introduction, p.book_introduction) AS bookIntroduction,
      b.learning_route AS learningRoute, b.word_order AS wordOrder,
      p.book_revision AS bookRevision, p.daily_new AS dailyNew, p.daily_review AS dailyReview
    FROM user_agent_profile p LEFT JOIN agent_book b ON b.book_id = p.book_id WHERE p.user_id = ?
  `);

  const upsert = database.prepare(`
    INSERT INTO user_agent_profile (user_id, book_id, book_introduction, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (user_id) DO UPDATE SET
      book_id = excluded.book_id,
      book_introduction = excluded.book_introduction,
      book_revision = user_agent_profile.book_revision + 1,
      updated_at = excluded.updated_at
    WHERE user_agent_profile.book_id <> excluded.book_id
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
  };
}

export type ProfileRepository = ReturnType<typeof createProfileRepository>;
