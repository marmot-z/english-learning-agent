import type { HelperClient } from '../../infrastructure/helper/client.js';
import type { Repositories } from '../repositories.js';
import { createTaskScope } from '../learning-tasks.js';
import type { LearningTasks } from '../learning-tasks.js';
import type { ProfileService, ProfileData } from '../profile/service.js';
import { RequestError } from '../../shared/request-error.js';
import { validateRoute } from './output.js';
import type { RoutePlanner, RouteUpdate } from './types.js';

export type RouteEvent = RouteUpdate | { type: 'done'; profile: ProfileData };

export function createRouteService(
  repositories: Repositories, helper: HelperClient, tasks: LearningTasks,
  planner: RoutePlanner, profileService: ProfileService, options: { routeTimeoutMs?: number },
) {
  const { activeRoutes, activePreparations } = tasks;

  function open(userId: number, token: string, input: { bookId: number; bookRevision: number }) {
    const profile = repositories.profiles.find(userId);

    if (!profile || profile.bookId !== input.bookId || profile.bookRevision !== input.bookRevision) {
      throw new RequestError(409, '词书已更换，请为当前词书重新规划');
    }

    const previous = activeRoutes.get(userId);

    if (
      (previous && !previous.controller.signal.aborted) ||
      (activePreparations.get(userId) && !activePreparations.get(userId)?.controller.signal.aborted)
    ) {
      throw new RequestError(409, '学习路线或单词正在准备中，请勿重复提交');
    }

    return {
      async run(signal: AbortSignal, onUpdate: (event: RouteEvent) => void): Promise<void> {
        const scope = createTaskScope(signal, options.routeTimeoutMs ?? 600_000, '学习路线规划超时，请重试');
        const { controller } = scope;
        activeRoutes.set(userId, { revision: input.bookRevision, controller });

        try {
          onUpdate({
            type: 'progress',
            stage: 'loading_words',
            completed: 0,
            total: 0,
          });
          const book = await helper.getBook(token, input.bookId, controller.signal);
          controller.signal.throwIfAborted();

          if (!book) {
            throw new RequestError(404, '该词书已不在目录中，请重新选择');
          }

          const words = await helper.getWords(token, input.bookId, controller.signal, (completed, total) => {
            onUpdate({
              type: 'progress',
              stage: 'loading_words',
              completed,
              total,
            });
          });
          controller.signal.throwIfAborted();

          onUpdate({
            type: 'progress',
            stage: 'planning',
            completed: 0,
            total: words.length,
          });
          const result = validateRoute(
            await planner({
              bookIntroduction: `${book.name}\n${profile.bookIntroduction || '词书目录未提供简介。'}`,
              words,
              signal: controller.signal,
              onUpdate,
            }),
            words.map((word) => word.topicId),
          );
          controller.signal.throwIfAborted();

          onUpdate({
            type: 'progress',
            stage: 'saving',
            completed: words.length,
            total: words.length,
          });
          const updated = repositories.profiles.saveLearningRoute(userId, input.bookId, input.bookRevision, result.rationale, result.topicIds);
          onUpdate({ type: 'done', profile: profileService.format(userId, updated, book) });
        } catch (error) {
          const reason = controller.signal.aborted ? controller.signal.reason : error;

          throw reason instanceof RequestError ? reason : new RequestError(500, '学习路线保存或生成失败，请重试');
        } finally {
          scope.dispose();
          if (activeRoutes.get(userId)?.controller === controller) {
            activeRoutes.delete(userId);
          }
        }
      },
    };
  }

  return { open };
}

export type RouteService = ReturnType<typeof createRouteService>;
