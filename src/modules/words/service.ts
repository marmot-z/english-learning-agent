import type { HelperClient } from '../../infrastructure/helper/client.js';
import type { Repositories } from '../repositories.js';
import type { LearningTasks } from '../learning-tasks.js';
import type { Profile } from '../profile/types.js';
import { RequestError } from '../../shared/request-error.js';
import { prepareWord, prepareWords } from './preparation.js';
import type { PreparationUpdate, PreparationResult, PreparedWord, WordGenerator } from './content.js';

export type PreparationInput = { bookId: number; bookRevision: number } |
  { sessionId: string; bookRevision: number; topicId: number };
export type PreparationEvent = PreparationUpdate | ({ type: 'done' } & PreparationResult) |
  { type: 'done'; sessionId: string; word: PreparedWord };

export function createPreparationService(
  repositories: Repositories, helper: HelperClient, tasks: LearningTasks,
  generateWords: WordGenerator, options: { preparationTimeoutMs?: number },
) {
  const { activeRoutes, activePreparations, assertPreparationAvailable } = tasks;

  async function sharedWordPreparation(
    signal: AbortSignal,
    token: string,
    userId: number,
    profile: Profile,
    sessionId: string,
    topicId: number,
    onUpdate: (event: PreparationUpdate) => void,
  ): Promise<PreparedWord> {
    const session = repositories.sessions.preparationTarget(userId, profile.bookRevision, sessionId, topicId);
    const existing = session.words.find((word) => word.topicId === topicId);

    if (existing) {
      onUpdate({ type: 'word_ready', word: existing });

      return existing;
    }

    const key = `${sessionId}:${profile.bookRevision}:${topicId}`;
    assertPreparationAvailable(userId, key);
    let job = activePreparations.get(userId);

    if (!job || job.controller.signal.aborted) {
      const controller = new AbortController();
      const observers = new Set<(event: PreparationUpdate) => void>();
      const timeout = setTimeout(
        () => controller.abort(new RequestError(504, '准备学习单词超时，请重试')),
        options.preparationTimeoutMs ?? 600_000,
      );
      // Defer execution until the first observer is registered; all subscribers share one model request.
      const promise = Promise.resolve().then(() => prepareWord({
        userId,
        token,
        snapshot: profile,
        repositories,
        helper,
        generate: generateWords,
        signal: controller.signal,
        sessionId,
        topicId,
        onUpdate: (event) => {
          for (const observer of observers) {
            observer(event);
          }
        },
      })).catch((error: unknown) => {
        throw controller.signal.aborted ? controller.signal.reason : error;
      }).finally(() => {
        clearTimeout(timeout);

        if (activePreparations.get(userId)?.controller === controller) {
          activePreparations.delete(userId);
        }
      });
      job = { key, controller, observers, promise };
      activePreparations.set(userId, job);
    }

    const subscription = job;
    subscription.observers.add(onUpdate);
    const release = () => {
      subscription.observers.delete(onUpdate);

      if (!subscription.observers.size) {
        subscription.controller.abort();
      }
    };
    signal.addEventListener('abort', release, { once: true });

    if (signal.aborted) {
      release();
    }

    try {
      return await subscription.promise;
    } finally {
      signal.removeEventListener('abort', release);
      release();
    }
  }

  function open(userId: number, token: string, input: PreparationInput) {
    const profile = repositories.profiles.find(userId);
    const isSingle = 'sessionId' in input;

    if (
      !profile ||
      profile.bookRevision !== input.bookRevision ||
      (!isSingle && (profile.bookId !== input.bookId || (!profile.wordOrder?.length && !repositories.sessions.active(userId, input.bookId))))
    ) {
      throw new RequestError(409, '词书已变化或学习路线尚未生成，请重新加载');
    }

    if (activeRoutes.get(userId) && !activeRoutes.get(userId)?.controller.signal.aborted) {
      throw new RequestError(409, '学习路线正在准备中，请稍后重试');
    }

    const session = isSingle ? repositories.sessions.preparationTarget(userId, input.bookRevision, input.sessionId, input.topicId)
      : repositories.sessions.start(userId, profile);
    const topicId = isSingle ? input.topicId : session?.topicIds[session.currentIndex];

    if (isSingle && session?.bookId !== profile.bookId) {
      throw new RequestError(409, '词书已变化，请重新加载');
    }

    if (session && topicId !== undefined && !session.words.some((word) => word.topicId === topicId)) {
      assertPreparationAvailable(userId, `${session.id}:${profile.bookRevision}:${topicId}`);
    }

    return {
      async run(signal: AbortSignal, onUpdate: (event: PreparationEvent) => void): Promise<void> {
        try {
          if (isSingle) {
            const word = await sharedWordPreparation(signal, token, userId, profile, input.sessionId, input.topicId, onUpdate);
            onUpdate({ type: 'done', sessionId: input.sessionId, word });
          } else {
            const result = await prepareWords({
              userId,
              token,
              snapshot: profile,
              repositories,
              helper,
              generate: generateWords,
              signal,
              onUpdate,
              prepareTarget: (sessionId, targetId) => sharedWordPreparation(signal, token, userId, profile, sessionId, targetId, onUpdate),
            });
            onUpdate({ type: 'done', ...result });
          }
        } catch (error) {
          if (signal.aborted) {
            throw signal.reason;
          }

          throw error instanceof RequestError ? error : new RequestError(500, '准备学习单词失败，请重试');
        }
      },
    };
  }

  return { open };
}

export type PreparationService = ReturnType<typeof createPreparationService>;
