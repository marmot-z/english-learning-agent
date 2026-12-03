import type { Repositories } from '../repositories.js';
import { createTaskScope } from '../learning-tasks.js';
import type { LearningTasks } from '../learning-tasks.js';
import { RequestError } from '../../shared/request-error.js';
import { currentWord, isClozeCommand } from './session.js';
import type { GradingCommand, StudyAction, StudySession } from './session.js';
import { createClozeGrader } from './cloze-grader.js';
import type { ClozeGrader } from './cloze.js';
import type { TranslationGrader } from './translation-grader.js';

export type GradingEvent = { type: 'progress' | 'done'; session: StudySession };

export function createStudyService(
  repositories: Repositories, tasks: LearningTasks,
  gradeTranslation: TranslationGrader, options: { gradingTimeoutMs?: number; clozeGrader?: ClozeGrader },
) {
  const { activeGrades } = tasks;

  return {
    current(userId: number) {
      const profile = repositories.profiles.find(userId);

      return {
        bookRevision: profile?.bookRevision ?? 0,
        session: profile ? repositories.sessions.current(userId, profile.bookId) : null,
      };
    },

    action(userId: number, command: StudyAction): StudySession {
      return repositories.sessions.action(userId, command);
    },

    openGrade(userId: number, command: GradingCommand) {
      if (activeGrades.get(userId) && !activeGrades.get(userId)?.signal.aborted) {
        throw new RequestError(409, '正在批改，请稍候');
      }

      const started = repositories.sessions.beginGrade(userId, command);

      return {
        async run(signal: AbortSignal, onUpdate: (event: GradingEvent) => void): Promise<void> {
          const scope = createTaskScope(signal, options.gradingTimeoutMs ?? 600_000, '批改超时，请重试');
          const { controller } = scope;
          activeGrades.set(userId, controller);

          try {
            if (started.replay) {
              onUpdate({ type: 'done', session: started.session });
            } else {
              onUpdate({ type: 'progress', session: started.session });
              const output = isClozeCommand(command) ?
                await (options.clozeGrader ?? createClozeGrader())(currentWord(started.session), command.answers, controller.signal) :
                await gradeTranslation(currentWord(started.session), command.answers, controller.signal);
              controller.signal.throwIfAborted();
              const session = repositories.sessions.finishGrade(userId, command, started.session.revision, output);
              onUpdate({ type: 'done', session });
            }
          } catch (error) {
            repositories.sessions.cancelGrade(userId, command);
            const reason = controller.signal.aborted ? controller.signal.reason : error;

            throw reason instanceof RequestError ? reason : new RequestError(502, '批改失败，请重试');
          } finally {
            scope.dispose();

            if (activeGrades.get(userId) === controller) {
              activeGrades.delete(userId);
            }
          }
        },
      };
    },
  };
}

export type StudyService = ReturnType<typeof createStudyService>;
