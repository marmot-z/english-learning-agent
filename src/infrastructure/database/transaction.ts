import type { DatabaseSync } from 'node:sqlite';

export function inTransaction<T>(database: DatabaseSync, work: () => T): T {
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
