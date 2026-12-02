import type { HelperClient } from '../../infrastructure/helper/client.js';
import type { Repositories } from '../repositories.js';
import { createTaskScope } from '../learning-tasks.js';
import { RequestError } from '../../shared/request-error.js';
import { validateRoute } from './output.js';
import type { RoutePlanner, RouteResult } from './types.js';

export function createRouteService(
  repositories: Repositories, helper: HelperClient, planner: RoutePlanner, options: { routeTimeoutMs?: number },
) {
  const activeBooks = new Map<number, AbortController>();

  return {
    async plan(token: string, bookId: number, signal: AbortSignal): Promise<RouteResult> {
      signal.throwIfAborted();

      if (activeBooks.has(bookId)) {
        throw new RequestError(409, '该词书正在规划中，请勿重复提交');
      }

      const scope = createTaskScope(signal, options.routeTimeoutMs ?? 1_800_000, '词书学习路线规划超时，请重试');
      const { controller } = scope;
      activeBooks.set(bookId, controller);

      try {
        const book = await helper.getBook(token, bookId, controller.signal);
        controller.signal.throwIfAborted();

        if (!book) {
          throw new RequestError(404, '该词书已不在目录中');
        }

        const words = await helper.getWords(token, bookId, controller.signal, () => {});
        controller.signal.throwIfAborted();
        const introduction = book.desc?.trim() ?? '';
        const result = validateRoute(await planner({
          bookName: book.name,
          bookIntroduction: introduction || '词书目录未提供简介。',
          words,
          signal: controller.signal,
        }), words.map((word) => word.topicId));
        controller.signal.throwIfAborted();
        repositories.books.save({ bookId, name: book.name, introduction }, result);

        return result;
      } catch (error) {
        const reason = controller.signal.aborted ? controller.signal.reason : error;

        throw reason instanceof RequestError ? reason : new RequestError(500, '词书学习路线保存或生成失败，请重试', { cause: reason });
      } finally {
        scope.dispose();
        activeBooks.delete(bookId);
      }
    },

    close(): void {
      for (const controller of activeBooks.values()) {
        controller.abort(new RequestError(503, '服务正在关闭，请稍后重试'));
      }
    },
  };
}

export type RouteService = ReturnType<typeof createRouteService>;
