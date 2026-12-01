import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { createHelperClient } from './helper-client.js';
import type { CatalogBook } from './helper-client.js';
import type { Profile, ProfileRepository } from './profile-repository.js';
import { RequestError } from './request-error.js';
import { createRoutePlanner } from './route-planner.js';
import { validateRoute } from './route-output.js';
import type { RoutePlanner, RouteUpdate } from './route-types.js';
import type { PreparationResult, PreparationUpdate, PreparedWord, WordGenerator } from './word-content.js';
import { createWordGenerator } from './word-generator.js';
import { prepareWord, prepareWords } from './word-preparation.js';
import { actionSchema, gradeCommandSchema, currentWord } from './study-session.js';
import type { GradeCommand } from './study-session.js';
import { createTranslationGrader } from './translation-grader.js';
import type { TranslationGrader } from './translation-grader.js';
import {
  createStudyAssessmentGenerator, createStudySuggestionsGenerator, validateAssessmentContent, validateSuggestionsContent,
} from './study-summary.js';
import type { StudyAssessmentGenerator, StudySuggestionsGenerator, SummaryPart } from './study-summary.js';

const profilePath = '/api/learning-agent/profile';
const selectBookBody = z.strictObject({ bookId: z.number().int().positive() });
const routeBody = z.strictObject({
  bookId: z.number().int().positive(),
  bookRevision: z.number().int().nonnegative(),
});
const prepareWordBody = z.strictObject({
  sessionId: z.string().uuid(),
  bookRevision: z.number().int().nonnegative(),
  topicId: z.number().int().positive(),
});
const planBody = z.strictObject({ dailyNew: z.number().int().nonnegative(), dailyReview: z.number().int().nonnegative() });
const summaryBody = z.strictObject({ part: z.enum(['assessment', 'suggestions']).optional() });

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage, limit = 4096, allowEmpty = false): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;

    if (size > limit) {
      throw new RequestError(413, '请求体过大');
    }

    chunks.push(bytes);
  }

  if (allowEmpty && size === 0) {
    return {};
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new RequestError(400, '请选择有效的词书');
  }
}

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

export function createAgentServer(
  helperBaseUrl: URL,
  profiles: ProfileRepository,
  options: {
    routePlanner?: RoutePlanner;
    routeTimeoutMs?: number;
    heartbeatMs?: number;
    wordGenerator?: WordGenerator;
    preparationTimeoutMs?: number;
    translationGrader?: TranslationGrader;
    gradingTimeoutMs?: number;
    assessmentGenerator?: StudyAssessmentGenerator;
    suggestionsGenerator?: StudySuggestionsGenerator;
    summaryTimeoutMs?: number;
  } = {},
) {
  const helper = createHelperClient(helperBaseUrl);
  const planner = options.routePlanner ?? createRoutePlanner();
  const activeRoutes = new Map<number, { revision: number; controller: AbortController }>();
  const activePreparations = new Map<number, {
    key: string;
    controller: AbortController;
    observers: Set<(event: PreparationUpdate) => void>;
    promise: Promise<PreparedWord>;
  }>();
  const generateWords = options.wordGenerator ?? createWordGenerator();
  const gradeTranslation = options.translationGrader ?? createTranslationGrader();
  const activeGrades = new Map<number, AbortController>();
  const generateAssessment = options.assessmentGenerator ?? createStudyAssessmentGenerator();
  const generateSuggestions = options.suggestionsGenerator ?? createStudySuggestionsGenerator();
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

  function profileData(userId: number, profile: Profile, book: CatalogBook | null) {
    // Derive counts from records so incomplete words never inflate progress.
    return {
      ...basicProfileData(profile, book),
      learnedCount: profiles.learnedCount(userId, profile.bookId),
      studySession: profiles.sessions.summary(userId, profile.bookId),
    };
  }

  function assertPreparationAvailable(userId: number, key?: string): void {
    const preparation = activePreparations.get(userId);

    if (
      (activeRoutes.get(userId) && !activeRoutes.get(userId)?.controller.signal.aborted) ||
      (preparation && !preparation.controller.signal.aborted && preparation.key !== key)
    ) {
      throw new RequestError(409, '学习路线或其他单词正在准备中，请稍后重试');
    }
  }

  async function sharedWordPreparation(
    response: ServerResponse,
    token: string,
    userId: number,
    profile: Profile,
    sessionId: string,
    topicId: number,
    onUpdate: (event: PreparationUpdate) => void,
  ): Promise<PreparedWord> {
    const session = profiles.sessions.preparationTarget(userId, profile.bookRevision, sessionId, topicId);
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
        profiles,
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
    response.once('close', release);

    if (response.destroyed) {
      release();
    }

    try {
      return await subscription.promise;
    } finally {
      response.removeListener('close', release);
      release();
    }
  }

  async function streamPreparation(
    response: ServerResponse,
    token: string,
    userId: number,
    input: z.infer<typeof routeBody> | z.infer<typeof prepareWordBody>,
  ) {
    const profile = profiles.find(userId);
    const isSingle = 'sessionId' in input;

    if (
      !profile ||
      profile.bookRevision !== input.bookRevision ||
      (!isSingle && (profile.bookId !== input.bookId || (!profile.wordOrder?.length && !profiles.sessions.active(userId, input.bookId))))
    ) {
      throw new RequestError(409, '词书已变化或学习路线尚未生成，请重新加载');
    }

    if (activeRoutes.get(userId) && !activeRoutes.get(userId)?.controller.signal.aborted) {
      throw new RequestError(409, '学习路线正在准备中，请稍后重试');
    }

    const session = isSingle ? profiles.sessions.preparationTarget(userId, input.bookRevision, input.sessionId, input.topicId)
      : profiles.sessions.start(userId, profile);
    const topicId = isSingle ? input.topicId : session?.topicIds[session.currentIndex];

    if (isSingle && session?.bookId !== profile.bookId) {
      throw new RequestError(409, '词书已变化，请重新加载');
    }

    if (session && topicId !== undefined && !session.words.some((word) => word.topicId === topicId)) {
      assertPreparationAvailable(userId, `${session.id}:${profile.bookRevision}:${topicId}`);
    }

    if (response.destroyed) {
      return;
    }

    const controller = new AbortController();
    const onClose = () => controller.abort();
    response.once('close', onClose);
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    });
    response.flushHeaders();
    const send = (
      event: PreparationUpdate | ({ type: 'done' } & PreparationResult) |
        { type: 'done'; sessionId: string; word: PreparedWord } | { type: 'error'; code: number; message: string },
    ) => {
      if (!response.destroyed) {
        response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      }
    };
    const heartbeat = setInterval(() => {
      if (!response.destroyed) {
        response.write(': heartbeat\n\n');
      }
    }, options.heartbeatMs ?? 10_000);

    try {
      if (isSingle) {
        const word = await sharedWordPreparation(response, token, userId, profile, input.sessionId, input.topicId, send);
        send({ type: 'done', sessionId: input.sessionId, word });
      } else {
        const result = await prepareWords({
          userId,
          token,
          snapshot: profile,
          profiles,
          helper,
          generate: generateWords,
          signal: controller.signal,
          onUpdate: send,
          prepareTarget: (sessionId, targetId) => sharedWordPreparation(response, token, userId, profile, sessionId, targetId, send),
        });
        send({ type: 'done', ...result });
      }
    } catch (error) {
      const reason = controller.signal.aborted ? controller.signal.reason : error;
      const failure = reason instanceof RequestError ? reason : new RequestError(500, '准备学习单词失败，请重试');
      send({ type: 'error', code: failure.status, message: failure.message });
    } finally {
      clearInterval(heartbeat);
      response.removeListener('close', onClose);
      controller.abort();
      response.end();
    }
  }

  async function streamRoute(response: ServerResponse, token: string, userId: number, input: z.infer<typeof routeBody>) {
    const profile = profiles.find(userId);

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

    if (response.destroyed) {
      return;
    }

    const controller = new AbortController();
    activeRoutes.set(userId, { revision: input.bookRevision, controller });
    const onClose = () => controller.abort();
    response.once('close', onClose);
    const timeout = setTimeout(
      () => controller.abort(new RequestError(504, '学习路线规划超时，请重试')),
      options.routeTimeoutMs ?? 600_000,
    );

    const send = (
      event: RouteUpdate | { type: 'done'; profile: ReturnType<typeof profileData> } | { type: 'error'; code: number; message: string },
    ) => {
      if (!response.destroyed) {
        response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      }
    };

    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    });
    response.flushHeaders();

    const heartbeat = setInterval(() => {
      if (!response.destroyed) {
        response.write(': heartbeat\n\n');
      }
    }, options.heartbeatMs ?? 10_000);

    try {
      send({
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
        send({
          type: 'progress',
          stage: 'loading_words',
          completed,
          total,
        });
      });
      controller.signal.throwIfAborted();

      send({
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
          onUpdate: send,
        }),
        words.map((word) => word.topicId),
      );
      controller.signal.throwIfAborted();

      send({
        type: 'progress',
        stage: 'saving',
        completed: words.length,
        total: words.length,
      });
      const updated = profiles.saveLearningRoute(userId, input.bookId, input.bookRevision, result.rationale, result.topicIds);
      send({ type: 'done', profile: profileData(userId, updated, book) });
    } catch (error) {
      if (!response.destroyed) {
        const reason = controller.signal.aborted ? controller.signal.reason : error;
        const failure = reason instanceof RequestError ? reason : new RequestError(500, '学习路线保存或生成失败，请重试');
        send({
          type: 'error',
          code: failure.status,
          message: failure.message,
        });
      }
    } finally {
      clearTimeout(timeout);
      clearInterval(heartbeat);
      response.removeListener('close', onClose);
      controller.abort();

      if (activeRoutes.get(userId)?.controller === controller) {
        activeRoutes.delete(userId);
      }

      response.end();
    }
  }

  async function streamGrading(response: ServerResponse, userId: number, command: GradeCommand): Promise<void> {
    if (response.destroyed) {
      return;
    }

    if (activeGrades.get(userId) && !activeGrades.get(userId)?.signal.aborted) {
      throw new RequestError(409, '正在批改，请稍候');
    }

    const started = profiles.sessions.beginGrade(userId, command);
    const controller = new AbortController();
    activeGrades.set(userId, controller);
    const onClose = () => controller.abort();
    response.once('close', onClose);
    const timeout = setTimeout(() => controller.abort(new RequestError(504, '翻译批改超时，请重试')), options.gradingTimeoutMs ?? 600_000);
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    });
    response.flushHeaders();
    const send = (event: string, data: unknown) => {
      if (!response.destroyed) {
        response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    };
    const heartbeat = setInterval(() => {
      if (!response.destroyed) {
        response.write(': heartbeat\n\n');
      }
    }, options.heartbeatMs ?? 10_000);

    try {
      if (started.replay) {
        send('done', { session: started.session });
      } else {
        send('progress', { session: started.session });
        const output = await gradeTranslation(currentWord(started.session), command.answers, controller.signal);
        controller.signal.throwIfAborted();
        const session = profiles.sessions.finishGrade(userId, command, started.session.revision, output);
        send('done', { session });
      }
    } catch (error) {
      profiles.sessions.cancelGrade(userId, command);
      const reason = controller.signal.aborted ? controller.signal.reason : error;
      const failure = reason instanceof RequestError ? reason : new RequestError(502, '翻译批改失败，请重试');
      send('error', { code: failure.status, message: failure.message });
    } finally {
      clearInterval(heartbeat);
      clearTimeout(timeout);
      response.removeListener('close', onClose);
      controller.abort();

      if (activeGrades.get(userId) === controller) {
        activeGrades.delete(userId);
      }

      response.end();
    }
  }

  function startSummaryPart(userId: number, sessionId: string, part: SummaryPart) {
    if (closing) {
      throw new RequestError(503, '服务已关闭，小结生成已中断，请重试');
    }

    const key = `${userId}:${sessionId}:${part}`;
    const existing = activeSummaries.get(key);

    if (existing) {
      return existing;
    }

    const started = profiles.summaries.begin(userId, sessionId, part);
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
          generateAssessment(started.summary, profiles.summaries.recentAssessments(userId, sessionId), controller.signal) :
          generateSuggestions(started.summary, controller.signal);
        const output = await Promise.race([generation, aborted]);
        controller.signal.throwIfAborted();

        if (part === 'assessment') {
          profiles.summaries.finishAssessment(sessionId, started.attemptId, validateAssessmentContent(output));
        } else {
          profiles.summaries.finishSuggestions(
            sessionId, started.attemptId, validateSuggestionsContent(output, started.summary, { requirePriority: true }),
          );
        }
      } catch (error) {
        const reason = controller.signal.aborted ? controller.signal.reason : error;
        const failure = reason instanceof RequestError ? reason : new RequestError(502, `${label}生成失败，请重试`);

        if (!running.stopped) {
          profiles.summaries.fail(sessionId, part, started.attemptId, failure.message);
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

  async function streamSummary(response: ServerResponse, userId: number, sessionId: string, part?: SummaryPart): Promise<void> {
    if (closing) {
      throw new RequestError(503, '服务已关闭，小结生成已中断，请重试');
    }

    const summary = profiles.summaries.get(userId, sessionId);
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

    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    });
    response.flushHeaders();
    const send = (event: string, data: unknown) => {
      if (!response.destroyed && !response.writableEnded) {
        response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    };
    const observer = () => send('progress', { summary: profiles.summaries.get(userId, sessionId) });

    for (const task of tasks) {
      task.observers.add(observer);
    }

    // A viewer may leave or refresh without cancelling the shared, cached generation.
    const onClose = () => {
      for (const task of tasks) {
        task.observers.delete(observer);
      }
    };
    response.once('close', onClose);
    const heartbeat = setInterval(() => {
      if (!response.destroyed) {
        response.write(': heartbeat\n\n');
      }
    }, options.heartbeatMs ?? 10_000);
    try {
      observer();
      const results = await Promise.allSettled(tasks.map((task) => task.promise));

      if (tasks.some((task) => task.stopped)) {
        throw new RequestError(503, '服务已关闭，小结生成已中断，请重试');
      }

      if (results.some((result) => result.status === 'rejected')) {
        throw new RequestError(500, '学习小结保存失败，请重新加载');
      }

      send('done', { summary: profiles.summaries.get(userId, sessionId) });
    } catch (error) {
      const failure = error instanceof RequestError ? error : new RequestError(500, '学习小结暂时无法读取，请重新加载');
      send('error', { code: failure.status, message: failure.message });
    } finally {
      clearInterval(heartbeat);
      onClose();
      response.removeListener('close', onClose);

      if (!response.destroyed && !response.writableEnded) {
        response.end();
      }
    }
  }

  const server = createServer(async (request, response) => {
    const path = request.url?.split('?', 1)[0];

    if (request.method === 'GET' && path === '/api/learning-agent/health') {
      sendJson(response, 200, { status: 'ok' });

      return;
    }

    const isRead = request.method === 'GET' && path === profilePath;
    const isWrite = request.method === 'PUT' && path === `${profilePath}/book`;
    const isRoute = request.method === 'POST' && path === `${profilePath}/learning-route`;
    const isPlan = request.method === 'PUT' && path === `${profilePath}/plan`;
    const isPrepare = request.method === 'POST' && path === `${profilePath}/prepare-words`;
    const isPrepareWord = request.method === 'POST' && path === `${profilePath}/study-session/prepare-word`;
    const isSession = request.method === 'GET' && path === `${profilePath}/study-session`;
    const isAction = request.method === 'POST' && path === `${profilePath}/study-session/actions`;
    const isGrade = request.method === 'POST' && path === `${profilePath}/study-session/grade-translation`;
    const isSummaryList = request.method === 'GET' && path === `${profilePath}/study-summaries`;
    const summaryMatch = path?.match(new RegExp(`^${profilePath}/study-summaries/([^/]+)(/generate)?$`));
    const isSummaryRead = request.method === 'GET' && !!summaryMatch && !summaryMatch[2];
    const isSummaryGenerate = request.method === 'POST' && !!summaryMatch && summaryMatch[2] === '/generate';

    if (!isRead && !isWrite && !isRoute && !isPlan && !isPrepare && !isPrepareWord && !isSession && !isAction && !isGrade &&
      !isSummaryList && !isSummaryRead && !isSummaryGenerate) {
      response.writeHead(404).end();

      return;
    }

    try {
      const token = request.headers.access_token;

      if (typeof token !== 'string' || !token.trim()) {
        throw new RequestError(401, '请重新登录');
      }

      const body =
        isWrite || isRoute || isPlan || isPrepare || isPrepareWord || isAction || isGrade || isSummaryGenerate
          ? await readBody(request, isAction || isGrade ? 32768 : 4096, isSummaryGenerate)
          : null;
      const selection = isWrite ? selectBookBody.safeParse(body) : null;
      const route = isRoute || isPrepare ? routeBody.safeParse(body) : null;
      const plan = isPlan ? planBody.safeParse(body) : null;
      const wordPreparation = isPrepareWord ? prepareWordBody.safeParse(body) : null;
      const summaryGeneration = isSummaryGenerate ? summaryBody.safeParse(body) : null;

      if (
        (selection && !selection.success) || (route && !route.success) || (plan && !plan.success) ||
        (wordPreparation && !wordPreparation.success)
      ) {
        throw new RequestError(400, '词书、选书版本或每日计划格式无效');
      }

      if (summaryGeneration && !summaryGeneration.success) {
        throw new RequestError(400, '请选择有效的小结生成部分');
      }

      const userId = await helper.getUserId(token);

      if (isSummaryList) {
        const query = new URL(request.url ?? '/', 'http://agent.local').searchParams;
        const bookId = z.coerce.number().int().positive().safeParse(query.get('bookId'));

        if (!bookId.success) {
          throw new RequestError(400, '请选择有效的词书');
        }

        sendJson(response, 200, { code: 200, data: profiles.summaries.list(userId, bookId.data, query.get('cursor')) });

        return;
      }

      if (isSummaryRead || isSummaryGenerate) {
        const id = z.string().uuid().safeParse(summaryMatch?.[1]);

        if (!id.success) {
          throw new RequestError(400, '学习小结编号无效');
        }

        if (isSummaryGenerate) {
          await streamSummary(response, userId, id.data, summaryGeneration?.success ? summaryGeneration.data.part : undefined);
        } else {
          sendJson(response, 200, { code: 200, data: profiles.summaries.get(userId, id.data) });
        }

        return;
      }

      if (wordPreparation?.success) {
        await streamPreparation(response, token, userId, wordPreparation.data);

        return;
      }

      if (isSession) {
        const profile = profiles.find(userId);
        sendJson(response, 200, {
          code: 200,
          data: {
            bookRevision: profile?.bookRevision ?? 0,
            session: profile ? profiles.sessions.current(userId, profile.bookId) : null,
          },
        });

        return;
      }

      if (isAction || isGrade) {
        if (isAction) {
          const command = actionSchema.safeParse(body);

          if (!command.success) {
            throw new RequestError(400, '学习提交格式无效');
          }

          sendJson(response, 200, { code: 200, data: profiles.sessions.action(userId, command.data) });
        } else {
          const command = gradeCommandSchema.safeParse(body);

          if (!command.success) {
            throw new RequestError(400, '翻译提交格式无效');
          }

          await streamGrading(response, userId, command.data);
        }

        return;
      }

      if (plan?.success) {
        const current = profiles.find(userId);

        if (!current) {
          throw new RequestError(409, '请先选择学习词书');
        }

        const book = await helper.getBook(token, current.bookId);
        const latest = profiles.find(userId);

        if (!latest || latest.bookId !== current.bookId || latest.bookRevision !== current.bookRevision) {
          throw new RequestError(409, '词书已更换，请重新加载后保存学习计划');
        }

        const updated = profiles.savePlan(userId, plan.data.dailyNew, plan.data.dailyReview);

        sendJson(response, 200, { code: 200, data: profileData(userId, updated, book) });

        return;
      }

      if (route?.success) {
        if (isPrepare) {
          await streamPreparation(response, token, userId, route.data);
        } else {
          await streamRoute(response, token, userId, route.data);
        }

        return;
      }

      if (!selection?.success) {
        const profile = profiles.find(userId);
        const data = profile && profileData(userId, profile, await helper.getBook(token, profile.bookId));
        sendJson(response, 200, { code: 200, data });

        return;
      }

      const book = await helper.getBook(token, selection.data.bookId);

      if (!book) {
        throw new RequestError(404, '该词书已不在目录中，请重新选择');
      }

      const previousProfile = profiles.find(userId);
      const profile = profiles.selectBook(userId, book.id, book.desc?.trim() || null);
      const active = activeRoutes.get(userId);

      if (active && active.revision !== profile.bookRevision) {
        active.controller.abort(new RequestError(409, '词书已更换，请为当前词书重新规划'));
      }

      if (previousProfile?.bookRevision !== profile.bookRevision) {
        activePreparations.get(userId)?.controller.abort(new RequestError(409, '词书选择已更新，请重新加载'));
        activeGrades.get(userId)?.abort(new RequestError(409, '词书选择已更新，请重新加载'));
      }

      sendJson(response, 200, { code: 200, data: profileData(userId, profile, book) });
    } catch (error) {
      request.resume();

      if (error instanceof RequestError) {
        sendJson(response, error.status, { code: error.status, message: error.message });

        return;
      }

      console.error('处理 Agent 学习档案失败');
      sendJson(response, 500, { code: 500, message: '处理学习档案失败，请稍后重试' });
    }
  });
  const originalClose = server.close.bind(server);
  server.close = (callback) => {
    closing = true;

    for (const task of activeSummaries.values()) {
      task.stopped = true;
      profiles.summaries.fail(task.sessionId, task.part, task.attemptId, '服务已关闭，小结生成已中断，请重试');
      task.controller.abort(new RequestError(503, '服务已关闭，小结生成已中断，请重试'));
    }

    return originalClose(callback);
  };

  return server;
}
