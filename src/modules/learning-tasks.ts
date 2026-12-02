import { RequestError } from '../shared/request-error.js';
import type { PreparationUpdate, PreparedWord } from './words/content.js';

export function createLearningTasks() {
  const activePreparations = new Map<number, {
    key: string;
    controller: AbortController;
    observers: Set<(event: PreparationUpdate) => void>;
    promise: Promise<PreparedWord>;
  }>();
  const activeGrades = new Map<number, AbortController>();
  function assertPreparationAvailable(userId: number, key?: string): void {
    const preparation = activePreparations.get(userId);

    if (preparation && !preparation.controller.signal.aborted && preparation.key !== key) {
      throw new RequestError(409, '其他单词正在准备中，请稍后重试');
    }
  }

  return {
    activePreparations,
    activeGrades,
    assertPreparationAvailable,

    bookSelected(userId: number, revision: number, previousRevision: number | undefined): void {
      if (previousRevision !== revision) {
        activePreparations.get(userId)?.controller.abort(new RequestError(409, '词书选择已更新，请重新加载'));
        activeGrades.get(userId)?.abort(new RequestError(409, '词书选择已更新，请重新加载'));
      }
    },
  };
}

export type LearningTasks = ReturnType<typeof createLearningTasks>;

export function createTaskScope(parent: AbortSignal, timeoutMs: number, timeoutMessage: string) {
  const controller = new AbortController();
  const abort = () => controller.abort(parent.reason);
  parent.addEventListener('abort', abort, { once: true });

  if (parent.aborted) {
    abort();
  }

  const timeout = setTimeout(() => controller.abort(new RequestError(504, timeoutMessage)), timeoutMs);

  return {
    controller,
    dispose(): void {
      clearTimeout(timeout);
      parent.removeEventListener('abort', abort);
      controller.abort();
    },
  };
}
