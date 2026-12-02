import type { DatabaseSync } from 'node:sqlite';

export function migrateDatabase(database: DatabaseSync): void {
  database.exec(`
    PRAGMA busy_timeout = 3000;

    CREATE TABLE IF NOT EXISTS agent_book (
      book_id INTEGER PRIMARY KEY CHECK (book_id > 0),
      book_name TEXT NOT NULL,
      book_introduction TEXT NOT NULL,
      learning_route TEXT NOT NULL,
      word_order TEXT NOT NULL CHECK (json_valid(word_order)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;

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

  database.exec(`
    CREATE TABLE IF NOT EXISTS user_agent_learning_record (
      id INTEGER PRIMARY KEY,
      session_id TEXT NOT NULL UNIQUE,
      user_id INTEGER NOT NULL,
      book_id INTEGER NOT NULL,
      new_topic_ids TEXT NOT NULL CHECK (json_valid(new_topic_ids)),
      review_topic_ids TEXT NOT NULL CHECK (json_valid(review_topic_ids)),
      score INTEGER CHECK (score BETWEEN 0 AND 100),
      evaluation TEXT,
      summary_content TEXT NOT NULL CHECK (json_valid(summary_content)),
      assessment_status TEXT NOT NULL DEFAULT 'idle' CHECK (assessment_status IN ('idle', 'generating', 'ready', 'failed')),
      assessment_error TEXT,
      assessment_attempt_id TEXT,
      suggestions_status TEXT NOT NULL DEFAULT 'idle' CHECK (suggestions_status IN ('idle', 'generating', 'ready', 'failed')),
      suggestions_error TEXT,
      suggestions_attempt_id TEXT,
      completed_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS learning_record_history ON user_agent_learning_record(user_id, book_id, completed_at DESC, session_id DESC);
    CREATE INDEX IF NOT EXISTS learning_record_assessment ON user_agent_learning_record(user_id, assessment_status, completed_at DESC, id DESC);
  `);
}
