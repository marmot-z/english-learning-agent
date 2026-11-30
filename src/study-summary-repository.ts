import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { RequestError } from './request-error.js';
import { sessionSchema } from './study-session.js';
import { buildStudySummary, parseStoredJson, validateTeachingContent } from './study-summary.js';
import type { StudySummary, SummaryHistoryItem, TeachingContent } from './study-summary.js';

const cursorSchema = z.object({ completedAt: z.string().datetime(), sessionId: z.string().uuid() });
const listStateSchema = z.object({ topicIds: z.array(z.number()) });
const statusSchema = z.enum(['idle', 'generating', 'ready', 'failed']);

export function createStudySummaryRepository(database: DatabaseSync) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS user_agent_study_summary (
      session_id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, book_id INTEGER NOT NULL,
      status TEXT NOT NULL, content TEXT, error TEXT, attempt_id TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS study_summary_history ON user_agent_study_session(user_id, book_id, status, updated_at DESC, id DESC);
    UPDATE user_agent_study_summary SET status = 'failed', error = '上次小结生成已中断，请重试', attempt_id = NULL
      WHERE status = 'generating';
  `);

  function get(userId: number, sessionId: string): StudySummary {
    const row = database.prepare('SELECT state, updated_at, status FROM user_agent_study_session WHERE id = ? AND user_id = ?').get(sessionId, userId);

    if (!row) {
      throw new RequestError(404, '学习小结不存在');
    }

    if (row.status !== 'completed') {
      throw new RequestError(409, '本批学习尚未完成');
    }

    const parsed = sessionSchema.safeParse(parseStoredJson(row.state));

    if (!parsed.success || typeof row.updated_at !== 'string') {
      throw new RequestError(500, '学习记录暂时无法读取');
    }

    const actions = database.prepare(
      "SELECT action_id, request_json, result_json FROM user_agent_study_action WHERE session_id = ? AND status = 'complete'",
    ).all(sessionId).map((action) => ({
      actionId: String(action.action_id), requestJson: action.request_json, resultJson: action.result_json,
    }));
    const summary = buildStudySummary(parsed.data, row.updated_at, actions);
    const cached = database.prepare('SELECT status, content, error FROM user_agent_study_summary WHERE session_id = ?').get(sessionId);

    if (cached) {
      const status = statusSchema.safeParse(cached.status);
      summary.teaching = {
        status: status.success ? status.data : 'failed',
        cards: [],
        strengths: [],
        error: typeof cached.error === 'string' ? cached.error : null,
      };

      if (summary.teaching.status === 'ready') {
        try {
          const content = validateTeachingContent(parseStoredJson(cached.content), summary);
          summary.teaching.cards = content.cards;
          summary.teaching.strengths = content.strengths;
        } catch {
          summary.teaching.status = 'failed';
          summary.teaching.error = '已保存的小教学暂时无法读取，请重试';
        }
      }
    }

    return summary;
  }

  return {
    get,

    list(userId: number, bookId: number, cursor: string | null): { items: SummaryHistoryItem[]; nextCursor: string | null } {
      let before: z.infer<typeof cursorSchema> | null = null;

      if (cursor !== null) {
        const parsed = cursor.length <= 2000 ? cursorSchema.safeParse(parseStoredJson(Buffer.from(cursor, 'base64url').toString('utf8'))) : null;

        if (!parsed?.success) {
          throw new RequestError(400, '小结分页位置无效，请重新加载');
        }

        before = parsed.data;
      }

      const select = `SELECT s.id, s.book_id, s.updated_at, s.state, c.status AS teaching_status
        FROM user_agent_study_session s LEFT JOIN user_agent_study_summary c ON c.session_id = s.id
        WHERE s.user_id = ? AND s.book_id = ? AND s.status = 'completed'`;
      const rows = before ? database.prepare(`${select} AND (s.updated_at < ? OR (s.updated_at = ? AND s.id < ?))
        ORDER BY s.updated_at DESC, s.id DESC LIMIT 21`).all(userId, bookId, before.completedAt, before.completedAt, before.sessionId) :
        database.prepare(`${select} ORDER BY s.updated_at DESC, s.id DESC LIMIT 21`).all(userId, bookId);
      const items: SummaryHistoryItem[] = rows.slice(0, 20).map((row) => {
        const state = listStateSchema.safeParse(parseStoredJson(row.state));
        const status = statusSchema.safeParse(row.teaching_status);

        return {
          sessionId: String(row.id), bookId, completedAt: String(row.updated_at), totalWords: state.success ? state.data.topicIds.length : 0,
          teachingStatus: status.success ? status.data : 'idle',
        };
      });
      const last = items.at(-1);

      return {
        items,
        nextCursor: rows.length > 20 && last ? Buffer.from(JSON.stringify({ completedAt: last.completedAt, sessionId: last.sessionId })).toString('base64url') : null,
      };
    },

    begin(userId: number, sessionId: string): { attemptId: string; summary: StudySummary } {
      const summary = get(userId, sessionId);

      if (summary.teaching.status === 'generating') {
        throw new RequestError(409, '正在生成学习小结，请稍候');
      }

      const attemptId = randomUUID();
      const now = new Date().toISOString();
      database.prepare(`INSERT INTO user_agent_study_summary
        (session_id, user_id, book_id, status, content, error, attempt_id, created_at, updated_at)
        VALUES (?, ?, ?, 'generating', NULL, NULL, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET status = 'generating', content = NULL, error = NULL,
          attempt_id = excluded.attempt_id, updated_at = excluded.updated_at`).run(sessionId, userId, summary.bookId, attemptId, now, now);
      summary.teaching = { status: 'generating', cards: [], strengths: [], error: null };

      return { attemptId, summary };
    },

    finish(sessionId: string, attemptId: string, content: TeachingContent): void {
      const result = database.prepare(`UPDATE user_agent_study_summary SET status = 'ready', content = ?, error = NULL,
        updated_at = ? WHERE session_id = ? AND status = 'generating' AND attempt_id = ?`)
        .run(JSON.stringify(content), new Date().toISOString(), sessionId, attemptId);

      if (result.changes !== 1) {
        throw new RequestError(409, '小结生成进度已变化，请重新加载');
      }
    },

    fail(sessionId: string, attemptId: string, message: string): void {
      database.prepare(`UPDATE user_agent_study_summary SET status = 'failed', error = ?, updated_at = ?
        WHERE session_id = ? AND status = 'generating' AND attempt_id = ?`).run(message, new Date().toISOString(), sessionId, attemptId);
    },
  };
}

export type StudySummaryRepository = ReturnType<typeof createStudySummaryRepository>;
