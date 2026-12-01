import type { HelperClient, CatalogBook } from '../../infrastructure/helper/client.js';
import type { Repositories } from '../repositories.js';
import type { LearningTasks } from '../learning-tasks.js';
import type { Profile } from './types.js';
import { RequestError } from '../../shared/request-error.js';

function basicProfileData(profile: Profile, book: CatalogBook | null) {
  return {
    ...profile,
    book: book && {
      id: book.id,
      name: book.name,
      img: book.img ?? '',
      total_words_count: book.total_words_count,
    },
  };
}

export function createProfileService(repositories: Repositories, helper: HelperClient, tasks: LearningTasks) {
  function format(userId: number, profile: Profile, book: CatalogBook | null) {
    // Derive counts from records so incomplete words never inflate progress.
    return {
      ...basicProfileData(profile, book),
      learnedCount: repositories.words.learnedCount(userId, profile.bookId),
      studySession: repositories.sessions.summary(userId, profile.bookId),
    };
  }

  return {
    format,

    async get(userId: number, token: string) {
      const profile = repositories.profiles.find(userId);

      return profile && format(userId, profile, await helper.getBook(token, profile.bookId));
    },

    async savePlan(userId: number, token: string, dailyNew: number, dailyReview: number) {
      const current = repositories.profiles.find(userId);

      if (!current) {
        throw new RequestError(409, '请先选择学习词书');
      }

      const book = await helper.getBook(token, current.bookId);
      const latest = repositories.profiles.find(userId);

      if (!latest || latest.bookId !== current.bookId || latest.bookRevision !== current.bookRevision) {
        throw new RequestError(409, '词书已更换，请重新加载后保存学习计划');
      }

      return format(userId, repositories.profiles.savePlan(userId, dailyNew, dailyReview), book);
    },

    async selectBook(userId: number, token: string, bookId: number) {
      const book = await helper.getBook(token, bookId);

      if (!book) {
        throw new RequestError(404, '该词书已不在目录中，请重新选择');
      }

      const previous = repositories.profiles.find(userId);
      const profile = repositories.profiles.selectBook(userId, book.id, book.desc?.trim() || null);
      tasks.bookSelected(userId, profile.bookRevision, previous?.bookRevision);

      return format(userId, profile, book);
    },
  };
}

export type ProfileService = ReturnType<typeof createProfileService>;
export type ProfileData = ReturnType<ProfileService['format']>;
