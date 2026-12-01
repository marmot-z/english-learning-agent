import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { RequestError } from './request-error.js';
import type { StudySession } from './study-session.js';
import {
  buildStudySummary, parseStoredJson, studySummarySchema, summaryStatusSchema,
  validateAssessmentContent, validateSuggestionsContent,
} from './study-summary.js';
import type {
  AssessmentContent, AssessmentHistoryItem, StudySummary, SummaryHistoryItem, SummaryPart, SuggestionsContent,
} from './study-summary.js';

const cursorSchema = z.object({ completedAt: z.string().datetime(), sessionId: z.string().uuid() });
const historyRowSchema = z.object({
  sessionId: z.string().uuid(),
  bookId: z.number().int().positive(),
  completedAt: z.string().datetime(),
  totalWords: z.number().int().nonnegative(),
  assessmentStatus: summaryStatusSchema,
  suggestionsStatus: summaryStatusSchema,
  score: z.number().int().min(0).max(100).nullable(),
  evaluation: z.string().nullable(),
}) satisfies z.ZodType<SummaryHistoryItem>;
const historySelect = `session_id AS sessionId, book_id AS bookId, completed_at AS completedAt,
  json_array_length(new_topic_ids) + json_array_length(review_topic_ids) AS totalWords,
  assessment_status AS assessmentStatus, suggestions_status AS suggestionsStatus, score, evaluation`;

export function createStudySummaryRepository(database: DatabaseSync) {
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

  for (const part of ['assessment', 'suggestions'] as const) {
    const message = part === 'assessment' ? '上次学习评价生成已中断，请重试' : '上次学习建议生成已中断，请重试';
    database.prepare(`UPDATE user_agent_learning_record SET ${part}_status = 'failed', ${part}_error = ?, ${part}_attempt_id = NULL,
      summary_content = json_set(summary_content, '$.${part}.status', 'failed', '$.${part}.error', ?), updated_at = ?
      WHERE ${part}_status = 'generating'`).run(message, message, new Date().toISOString());
  }

  function get(userId: number, sessionId: string): StudySummary {
    const row = database.prepare('SELECT summary_content FROM user_agent_learning_record WHERE session_id = ? AND user_id = ?').get(sessionId, userId);

    if (!row) {
      const session = database.prepare('SELECT status FROM user_agent_study_session WHERE id = ? AND user_id = ?').get(sessionId, userId);

      if (session && session.status !== 'completed') {
        throw new RequestError(409, '本批学习尚未完成');
      }

      throw new RequestError(404, '学习小结不存在');
    }

    const parsed = studySummarySchema.safeParse(parseStoredJson(row.summary_content));

    if (!parsed.success || parsed.data.sessionId !== sessionId) {
      throw new RequestError(500, '学习记录暂时无法读取');
    }

    const summary = parsed.data;

    if (summary.assessment.status === 'ready') {
      try {
        validateAssessmentContent(summary.assessment);
      } catch {
        throw new RequestError(500, '已保存的学习评价暂时无法读取');
      }
    }

    if (summary.suggestions.status === 'ready') {
      try {
        const suggestions = validateSuggestionsContent(summary.suggestions, summary);
        summary.suggestions = { ...summary.suggestions, ...suggestions };
      } catch {
        throw new RequestError(500, '已保存的学习建议暂时无法读取');
      }
    }

    return summary;
  }

  function finish(sessionId: string, attemptId: string, part: SummaryPart, content: AssessmentContent | SuggestionsContent): void {
    const row = database.prepare('SELECT user_id FROM user_agent_learning_record WHERE session_id = ?').get(sessionId);

    if (!row || typeof row.user_id !== 'number') {
      throw new RequestError(404, '学习小结不存在');
    }

    const summary = get(row.user_id, sessionId);
    const updatedAt = new Date().toISOString();
    let changed = false;

    if (part === 'assessment') {
      const assessment = validateAssessmentContent(content);
      const section = { status: 'ready', ...assessment, error: null };
      const result = database.prepare(`UPDATE user_agent_learning_record SET assessment_status = 'ready', assessment_error = NULL,
        assessment_attempt_id = NULL, score = ?, evaluation = ?,
        summary_content = json_set(summary_content, '$.assessment', json(?)), updated_at = ?
        WHERE session_id = ? AND assessment_status = 'generating' AND assessment_attempt_id = ?`)
        .run(assessment.score, assessment.evaluation, JSON.stringify(section), updatedAt, sessionId, attemptId);
      changed = result.changes === 1;
    } else {
      const section = { status: 'ready', ...validateSuggestionsContent(content, summary, { requirePriority: true }), error: null };
      const result = database.prepare(`UPDATE user_agent_learning_record SET suggestions_status = 'ready', suggestions_error = NULL,
        suggestions_attempt_id = NULL, summary_content = json_set(summary_content, '$.suggestions', json(?)), updated_at = ?
        WHERE session_id = ? AND suggestions_status = 'generating' AND suggestions_attempt_id = ?`)
        .run(JSON.stringify(section), updatedAt, sessionId, attemptId);
      changed = result.changes === 1;
    }

    if (!changed) {
      throw new RequestError(409, '小结生成进度已变化，请重新加载');
    }
  }

  return {
    get,

    recordCompleted(session: StudySession, completedAt: string): void {
      if (session.status !== 'completed') {
        throw new RequestError(409, '本批学习尚未完成');
      }

      const actions = database.prepare(
        "SELECT action_id, request_json, result_json FROM user_agent_study_action WHERE session_id = ? AND status = 'complete'",
      ).all(session.id).map((action) => ({
        actionId: String(action.action_id), requestJson: action.request_json, resultJson: action.result_json,
      }));
      const summary = buildStudySummary(session, completedAt, actions);
      const content = studySummarySchema.parse(summary);
      database.prepare(`INSERT INTO user_agent_learning_record
        (session_id, user_id, book_id, new_topic_ids, review_topic_ids, summary_content, completed_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(session_id) DO NOTHING`)
        .run(session.id, session.userId, session.bookId, JSON.stringify(content.newTopicIds), JSON.stringify(content.reviewTopicIds),
          JSON.stringify(content), completedAt, completedAt, completedAt);
    },

    list(userId: number, bookId: number, cursor: string | null): { items: SummaryHistoryItem[]; nextCursor: string | null } {
      let before: z.infer<typeof cursorSchema> | null = null;

      if (cursor !== null) {
        const parsed = cursor.length <= 2000 ? cursorSchema.safeParse(parseStoredJson(Buffer.from(cursor, 'base64url').toString('utf8'))) : null;

        if (!parsed?.success) {
          throw new RequestError(400, '小结分页位置无效，请重新加载');
        }

        before = parsed.data;
      }

      const select = `SELECT ${historySelect} FROM user_agent_learning_record WHERE user_id = ? AND book_id = ?`;
      const rows = before ? database.prepare(`${select} AND (completed_at < ? OR (completed_at = ? AND session_id < ?))
        ORDER BY completed_at DESC, session_id DESC LIMIT 21`).all(userId, bookId, before.completedAt, before.completedAt, before.sessionId) :
        database.prepare(`${select} ORDER BY completed_at DESC, session_id DESC LIMIT 21`).all(userId, bookId);
      const items = rows.slice(0, 20).map((row) => historyRowSchema.parse(row));
      const last = items.at(-1);

      return {
        items,
        nextCursor: rows.length > 20 && last ? Buffer.from(JSON.stringify({ completedAt: last.completedAt, sessionId: last.sessionId })).toString('base64url') : null,
      };
    },

    recentAssessments(userId: number, sessionId: string): AssessmentHistoryItem[] {
      const current = database.prepare('SELECT id, completed_at FROM user_agent_learning_record WHERE session_id = ? AND user_id = ?').get(sessionId, userId);

      if (!current || typeof current.id !== 'number' || typeof current.completed_at !== 'string') {
        throw new RequestError(404, '学习小结不存在');
      }

      const rows = database.prepare(`SELECT ${historySelect} FROM user_agent_learning_record
        WHERE user_id = ? AND assessment_status = 'ready' AND score IS NOT NULL AND evaluation IS NOT NULL
          AND (completed_at < ? OR (completed_at = ? AND id < ?))
        ORDER BY completed_at DESC, id DESC LIMIT 3`).all(userId, current.completed_at, current.completed_at, current.id);

      return rows.map((row) => {
        const parsed = historyRowSchema.extend({ score: z.number().int().min(0).max(100), evaluation: z.string().min(1) }).parse(row);

        return {
          sessionId: parsed.sessionId,
          bookId: parsed.bookId,
          completedAt: parsed.completedAt,
          totalWords: parsed.totalWords,
          score: parsed.score,
          evaluation: parsed.evaluation,
        };
      });
    },

    begin(userId: number, sessionId: string, part: SummaryPart): { attemptId: string; summary: StudySummary } {
      const summary = get(userId, sessionId);

      if (summary[part].status === 'generating') {
        throw new RequestError(409, '正在生成学习小结，请稍候');
      }

      if (summary[part].status === 'ready') {
        throw new RequestError(409, '学习小结已经生成，请重新加载');
      }

      const attemptId = randomUUID();
      const now = new Date().toISOString();
      summary[part].status = 'generating';
      summary[part].error = null;
      const result = database.prepare(`UPDATE user_agent_learning_record SET ${part}_status = 'generating', ${part}_error = NULL,
        ${part}_attempt_id = ?, summary_content = json_set(summary_content, '$.${part}.status', 'generating', '$.${part}.error', NULL),
        updated_at = ? WHERE session_id = ? AND user_id = ? AND ${part}_status IN ('idle', 'failed')`)
        .run(attemptId, now, sessionId, userId);

      if (result.changes !== 1) {
        throw new RequestError(409, '小结生成进度已变化，请重新加载');
      }

      return { attemptId, summary };
    },

    finishAssessment(sessionId: string, attemptId: string, content: AssessmentContent): void {
      finish(sessionId, attemptId, 'assessment', content);
    },

    finishSuggestions(sessionId: string, attemptId: string, content: SuggestionsContent): void {
      finish(sessionId, attemptId, 'suggestions', content);
    },

    fail(sessionId: string, part: SummaryPart, attemptId: string, message: string): void {
      database.prepare(`UPDATE user_agent_learning_record SET ${part}_status = 'failed', ${part}_error = ?, ${part}_attempt_id = NULL,
        summary_content = json_set(summary_content, '$.${part}.status', 'failed', '$.${part}.error', ?), updated_at = ?
        WHERE session_id = ? AND ${part}_status = 'generating' AND ${part}_attempt_id = ?`)
        .run(message, message, new Date().toISOString(), sessionId, attemptId);
    },
  };
}

export type StudySummaryRepository = ReturnType<typeof createStudySummaryRepository>;
