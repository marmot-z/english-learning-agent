import type { Repositories } from '../repositories.js';
import { RequestError } from '../../shared/request-error.js';
import { validateAssessmentContent, validateSuggestionsContent } from './validators.js';
import type { StudyAssessmentGenerator, StudySuggestionsGenerator, SummaryPart, StudySummary } from './types.js';

export function createSummaryService(
  repositories: Repositories, generateAssessment: StudyAssessmentGenerator,
  generateSuggestions: StudySuggestionsGenerator, options: { summaryTimeoutMs?: number },
) {
  let closing = false;
  const activeSummaries = new Map<string, {
    userId: number;
    sessionId: string;
    part: SummaryPart;
    attemptId: string;
    stopped: boolean;
    controller: AbortController;
    observers: Set<() => void>;
    promise: Promise<void>;
  }>();

  function startSummaryPart(userId: number, sessionId: string, part: SummaryPart) {
    if (closing) {
      throw new RequestError(503, '服务已关闭，小结生成已中断，请重试');
    }

    const key = `${userId}:${sessionId}:${part}`;
    const existing = activeSummaries.get(key);

    if (existing) {
      return existing;
    }

    const started = repositories.summaries.begin(userId, sessionId, part);
    const controller = new AbortController();
    const observers = new Set<() => void>();
    const running = { userId, sessionId, part, attemptId: started.attemptId, stopped: false, controller, observers, promise: Promise.resolve() };
    activeSummaries.set(key, running);
    const label = part === 'assessment' ? '评分与评价' : '改进建议';
    const timeout = setTimeout(
      () => controller.abort(new RequestError(504, `${label}生成超时，请重试`)), options.summaryTimeoutMs ?? 600_000,
    );

    // Register viewers before starting either independent model request.
    running.promise = Promise.resolve().then(async () => {
      let onAbort = () => {};

      try {
        controller.signal.throwIfAborted();
        const aborted = new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(controller.signal.reason);
          controller.signal.addEventListener('abort', onAbort, { once: true });
        });
        const generation = part === 'assessment' ?
          generateAssessment(started.summary, repositories.summaries.recentAssessments(userId, sessionId), controller.signal) :
          generateSuggestions(started.summary, controller.signal);
        const output = await Promise.race([generation, aborted]);
        controller.signal.throwIfAborted();

        if (part === 'assessment') {
          repositories.summaries.finishAssessment(sessionId, started.attemptId, validateAssessmentContent(output));
        } else {
          repositories.summaries.finishSuggestions(
            sessionId, started.attemptId, validateSuggestionsContent(output, started.summary, { requirePriority: true }),
          );
        }
      } catch (error) {
        const reason = controller.signal.aborted ? controller.signal.reason : error;
        const failure = reason instanceof RequestError ? reason : new RequestError(502, `${label}生成失败，请重试`);

        if (!running.stopped) {
          repositories.summaries.fail(sessionId, part, started.attemptId, failure.message);
        }
      } finally {
        clearTimeout(timeout);
        controller.signal.removeEventListener('abort', onAbort);

        // Each observer reads the latest saved snapshot, so one result cannot overwrite the other.
        for (const observer of observers) {
          try {
            observer();
          } catch (error) {
            console.error('推送学习小结进度失败', { sessionId, part }, error);
          }
        }

        observers.clear();

        if (activeSummaries.get(key) === running) {
          activeSummaries.delete(key);
        }
      }
    });

    return running;
  }

  function open(userId: number, sessionId: string, part?: SummaryPart) {
    if (closing) {
      throw new RequestError(503, '服务已关闭，小结生成已中断，请重试');
    }

    const summary = repositories.summaries.get(userId, sessionId);
    const parts: SummaryPart[] = part ? [part] : ['assessment', 'suggestions'];
    const tasks: ReturnType<typeof startSummaryPart>[] = [];

    for (const target of parts) {
      const existing = activeSummaries.get(`${userId}:${sessionId}:${target}`);

      if (existing) {
        tasks.push(existing);
      } else if (summary[target].status === 'idle' || (part && summary[target].status === 'failed')) {
        tasks.push(startSummaryPart(userId, sessionId, target));
      } else if (summary[target].status === 'generating') {
        throw new RequestError(409, '学习小结正在生成，请稍后重新加载');
      }
    }

    return {
      async run(signal: AbortSignal, onUpdate: (summary: StudySummary) => void): Promise<StudySummary> {
        const observer = () => onUpdate(repositories.summaries.get(userId, sessionId));
        const release = () => {
          for (const task of tasks) {
            task.observers.delete(observer);
          }
        };

        for (const task of tasks) {
          task.observers.add(observer);
        }

        signal.addEventListener('abort', release, { once: true });

        if (signal.aborted) {
          release();
        }

        try {
          observer();
          const results = await Promise.allSettled(tasks.map((task) => task.promise));

          if (tasks.some((task) => task.stopped)) {
            throw new RequestError(503, '服务已关闭，小结生成已中断，请重试');
          }

          if (results.some((result) => result.status === 'rejected')) {
            throw new RequestError(500, '学习小结保存失败，请重新加载');
          }

          return repositories.summaries.get(userId, sessionId);
        } catch (error) {
          throw error instanceof RequestError ? error : new RequestError(500, '学习小结暂时无法读取，请重新加载');
        } finally {
          signal.removeEventListener('abort', release);
          release();
        }
      },
    };
  }

  return {
    open,
    get: repositories.summaries.get,
    list: repositories.summaries.list,

    close(): void {
      closing = true;

      for (const task of activeSummaries.values()) {
        task.stopped = true;
        repositories.summaries.fail(task.sessionId, task.part, task.attemptId, '服务已关闭，小结生成已中断，请重试');
        task.controller.abort(new RequestError(503, '服务已关闭，小结生成已中断，请重试'));
      }
    },
  };
}

export type SummaryService = ReturnType<typeof createSummaryService>;
