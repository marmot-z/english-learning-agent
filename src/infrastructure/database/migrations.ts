import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

export function migrateDatabase(database: DatabaseSync): void {
  database.exec('PRAGMA busy_timeout = 3000;');
  database.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));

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
}
