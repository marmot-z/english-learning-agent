import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { RequestError } from '../../shared/request-error.js';
import { inTransaction } from '../../infrastructure/database/transaction.js';
import type { ProfileRepository } from '../profile/repository.js';
import type { PreparationSnapshot } from '../profile/types.js';
import type { AiContent, WordDetails } from './content.js';

export function createWordRepository(database: DatabaseSync, assertBook: ProfileRepository['assertBook']) {
  function writePrepared(userId: number, snapshot: PreparationSnapshot, write: () => void): void {
    inTransaction(database, () => {
      assertBook(userId, snapshot.bookId, snapshot.bookRevision);
      write();
    });
  }

  return {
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

  };
}

export type WordRepository = ReturnType<typeof createWordRepository>;
