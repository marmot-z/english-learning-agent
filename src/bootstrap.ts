import type { Server } from 'node:http';
import { openDatabase } from './infrastructure/database/connection.js';
import { migrateDatabase } from './infrastructure/database/migrations.js';
import { createHelperClient } from './infrastructure/helper/client.js';
import { createProfileRepository } from './modules/profile/repository.js';
import { createBookRepository } from './modules/learning-route/repository.js';
import { createWordRepository } from './modules/words/repository.js';
import { createStudySessionRepository } from './modules/study/repository.js';
import { createStudySummaryRepository } from './modules/summary/repository.js';
import type { Repositories } from './modules/repositories.js';
import { createLearningTasks } from './modules/learning-tasks.js';
import { createProfileService } from './modules/profile/service.js';
import { createRouteService } from './modules/learning-route/service.js';
import { createPreparationService } from './modules/words/service.js';
import { createStudyService } from './modules/study/service.js';
import { createSummaryService } from './modules/summary/service.js';
import { createRoutePlanner } from './modules/learning-route/planner.js';
import type { RoutePlanner } from './modules/learning-route/types.js';
import { createWordGenerator } from './modules/words/generator.js';
import type { ReviewGenerator } from './modules/words/review.js';
import type { ClozeGrader } from './modules/study/cloze.js';
import type { WordGenerator } from './modules/words/content.js';
import { createTranslationGrader } from './modules/study/translation-grader.js';
import type { TranslationGrader } from './modules/study/translation-grader.js';
import { createStudyAssessmentGenerator, createStudySuggestionsGenerator } from './modules/summary/generator.js';
import type { StudyAssessmentGenerator, StudySuggestionsGenerator } from './modules/summary/types.js';
import { createHttpApp } from './http/app.js';
import { profileRoutes } from './http/routes/profile.js';
import { learningRouteRoutes } from './http/routes/learning-route.js';
import { preparationRoutes } from './http/routes/preparation.js';
import { studyRoutes } from './http/routes/study.js';
import { summaryRoutes } from './http/routes/summary.js';

export interface AgentServerOptions {
  internalApiKey?: string;
  routePlanner?: RoutePlanner;
  routeTimeoutMs?: number;
  heartbeatMs?: number;
  wordGenerator?: WordGenerator;
  reviewGenerator?: ReviewGenerator;
  clozeGrader?: ClozeGrader;
  preparationTimeoutMs?: number;
  translationGrader?: TranslationGrader;
  gradingTimeoutMs?: number;
  assessmentGenerator?: StudyAssessmentGenerator;
  suggestionsGenerator?: StudySuggestionsGenerator;
  summaryTimeoutMs?: number;
}

export function openRepositories(filename: string): Repositories {
  const database = openDatabase(filename);

  try {
    migrateDatabase(database);
    const books = createBookRepository(database);
    const profiles = createProfileRepository(database);
    const words = createWordRepository(database, profiles.assertBook);
    const summaries = createStudySummaryRepository(database);
    const sessions = createStudySessionRepository(database, { assertBook: profiles.assertBook, onCompleted: summaries.recordCompleted });
    summaries.recoverInterrupted();
    sessions.recoverInterrupted();

    return { books, profiles, words, sessions, summaries, close: () => database.close() };
  } catch (error) {
    database.close();
    throw error;
  }
}

export function createAgentServer(helperBaseUrl: URL, repositories: Repositories, options: AgentServerOptions = {}): Server {
  const helper = createHelperClient(helperBaseUrl);
  const tasks = createLearningTasks();
  const profiles = createProfileService(repositories, helper, tasks);
  const routes = createRouteService(repositories, helper, options.routePlanner ?? createRoutePlanner(), options);
  const preparation = createPreparationService(repositories, helper, tasks, options.wordGenerator ?? createWordGenerator(), options);
  const study = createStudyService(repositories, tasks, options.translationGrader ?? createTranslationGrader(), options);
  const summaries = createSummaryService(
    repositories, options.assessmentGenerator ?? createStudyAssessmentGenerator(),
    options.suggestionsGenerator ?? createStudySuggestionsGenerator(), options,
  );
  const server = createHttpApp([
    ...profileRoutes(profiles),
    ...learningRouteRoutes(routes, options.internalApiKey),
    ...preparationRoutes(preparation, options.heartbeatMs),
    ...studyRoutes(study, options.heartbeatMs),
    ...summaryRoutes(summaries, options.heartbeatMs),
  ], helper.getUserId);
  const originalClose = server.close.bind(server);
  server.close = (callback) => {
    routes.close();
    summaries.close();

    return originalClose(callback);
  };

  return server;
}
