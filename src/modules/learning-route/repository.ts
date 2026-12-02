import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { RouteResult } from './types.js';

const bookRow = z.object({
  bookId: z.number().int().positive(),
  name: z.string(),
  introduction: z.string(),
  rationale: z.string(),
  topicIds: z.string().transform((value) => z.array(z.number().int().positive()).parse(JSON.parse(value))),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export function createBookRepository(database: DatabaseSync) {
  const select = database.prepare(`
    SELECT book_id AS bookId, book_name AS name, book_introduction AS introduction,
      learning_route AS rationale, word_order AS topicIds, created_at AS createdAt, updated_at AS updatedAt
    FROM agent_book WHERE book_id = ?
  `);
  const upsert = database.prepare(`
    INSERT INTO agent_book (book_id, book_name, book_introduction, learning_route, word_order, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (book_id) DO UPDATE SET
      book_name = excluded.book_name,
      book_introduction = excluded.book_introduction,
      learning_route = excluded.learning_route,
      word_order = excluded.word_order,
      updated_at = excluded.updated_at
  `);

  return {
    find(bookId: number): z.infer<typeof bookRow> | null {
      const row = select.get(bookId);

      return row ? bookRow.parse(row) : null;
    },

    save(book: { bookId: number; name: string; introduction: string }, route: RouteResult): void {
      const now = new Date().toISOString();
      upsert.run(book.bookId, book.name, book.introduction, route.rationale, JSON.stringify(route.topicIds), now, now);
    },
  };
}

export type BookRepository = ReturnType<typeof createBookRepository>;
