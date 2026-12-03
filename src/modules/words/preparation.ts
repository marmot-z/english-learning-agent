import { z } from 'zod';
import type { HelperClient } from '../../infrastructure/helper/client.js';
import type { Repositories } from '../repositories.js';
import type { PreparationSnapshot } from '../profile/types.js';
import { RequestError } from '../../shared/request-error.js';
import { aiContentSchema, cachedAiSchema, wordDetailsSchema } from './content.js';
import { validateReviewContent } from './review.js';
import { createReviewGenerator } from './review-generator.js';
import type { ReviewContent, ReviewGenerator } from './review.js';
import type { PreparationResult, PreparationUpdate, PreparedWord, TopicKey, WordGenerator } from './content.js';

const keyOf = (key: TopicKey) => `${key.topic_id}:${key.word_level_id}:${key.tag_id}`;

interface PreparationInput {
  userId: number;
  token: string;
  snapshot: PreparationSnapshot;
  repositories: Pick<Repositories, 'profiles' | 'words' | 'sessions'>;
  helper: HelperClient;
  generate: WordGenerator;
  generateReview?: ReviewGenerator;
  signal: AbortSignal;
  onUpdate: (event: PreparationUpdate) => void;
}

export async function prepareWord(input: PreparationInput & { sessionId: string; topicId: number }): Promise<PreparedWord> {
  const { userId, token, snapshot, repositories, helper, generate, signal, onUpdate, sessionId, topicId } = input;
  const assertCurrent = () => {
    signal.throwIfAborted();
    repositories.profiles.assertBook(userId, snapshot.bookId, snapshot.bookRevision);
  };
  assertCurrent();
  const session = repositories.sessions.preparationTarget(userId, snapshot.bookRevision, sessionId, topicId);
  const existing = session.words.find((word) => word.topicId === topicId);

  if (existing) {
    onUpdate({ type: 'word_ready', word: existing });

    return existing;
  }

  if (session.reviewTopicIds.includes(topicId)) {
    const cached = repositories.words.findWord(userId, snapshot.bookId, topicId);
    const source = cachedAiSchema.safeParse(cached.ai);

    if (!source.success) {
      throw new RequestError(502, '原学习内容无法读取，请重新准备');
    }

    onUpdate({ type: 'progress', stage: 'loading_details', completed: 0, total: 1 });
    const parsed = wordDetailsSchema.safeParse(cached.details);
    let details = parsed.success && parsed.data.topicId === topicId ? parsed.data : null;

    if (!details) {
      const roadmap = await helper.getRoadmap(token, snapshot.bookId, signal);
      assertCurrent();
      const matches = roadmap.filter((item) => item.topic_id === topicId);
      const key = matches[0];

      if (!key || matches.some((item) => keyOf(item) !== keyOf(key))) {
        throw new RequestError(502, '复习单词缺少唯一的词书资料');
      }

      details = await helper.getWordDetails(token, key, signal);
      assertCurrent();
    }

    onUpdate({ type: 'progress', stage: 'generating', completed: 0, total: 1 });
    const generated = await (input.generateReview ?? createReviewGenerator())(details, source.data.content, signal);
    assertCurrent();
    let reviewContent: ReviewContent;

    try {
      reviewContent = validateReviewContent(generated, source.data.content);
    } catch {
      throw new RequestError(502, 'AI 复习素材缺失、重复或格式无效，请重试');
    }

    const word: PreparedWord = { topicId, details, aiContent: source.data.content, reviewContent };
    repositories.sessions.savePreparedWord(userId, snapshot, sessionId, word);
    onUpdate({ type: 'progress', stage: 'saving', completed: 1, total: 1 });
    onUpdate({ type: 'word_ready', word });

    return word;
  }

  onUpdate({ type: 'progress', stage: 'loading_details', completed: 0, total: 1 });
  const roadmap = await helper.getRoadmap(token, snapshot.bookId, signal);
  assertCurrent();
  const matches = roadmap.filter((key) => key.topic_id === topicId);
  const key = matches[0];

  if (!key || matches.some((item) => keyOf(item) !== keyOf(key))) {
    throw new RequestError(502, '路线中的单词缺少唯一的词书资料，请重新检查路线');
  }

  const cached = repositories.words.findWord(userId, snapshot.bookId, topicId);
  const parsed = wordDetailsSchema.safeParse(cached.details);
  const reusable = parsed.success && parsed.data.topicId === topicId && keyOf(parsed.data.topicKey) === keyOf(key);
  const details = reusable ? parsed.data : await helper.getWordDetails(token, key, signal);
  assertCurrent();

  if (!reusable) {
    repositories.words.saveWordDetails(userId, snapshot, details);
  }

  const requested = key.options.filter((id) => id !== topicId);

  if (JSON.stringify(details.optionTopicIds) !== JSON.stringify(requested)) {
    details.optionTopicIds = requested;
    details.options = details.options.filter((item) => requested.includes(item.topicId));
    details.unavailableOptionIds = details.unavailableOptionIds.filter((id) => requested.includes(id));
    details.optionsReady = false;
  }

  if (details.options.some((item) => item.chinese === undefined)) {
    details.optionsReady = false;
  }

  if (!details.optionsReady) {
    try {
      for (const id of requested) {
        if (
          details.options.some((item) => item.topicId === id && item.chinese !== undefined) ||
          details.unavailableOptionIds.includes(id)
        ) {
          continue;
        }

        const spelling = await helper.getOptionWord(
          token,
          { topic_id: id, word_level_id: key.word_level_id, tag_id: key.tag_id },
          signal,
        );
        assertCurrent();

        if (spelling) {
          details.options = details.options.filter((item) => item.topicId !== id);
          details.options.push({ topicId: id, ...spelling });
        } else {
          details.unavailableOptionIds.push(id);
        }
      }

      details.optionsReady = true;
    } finally {
      assertCurrent();
      repositories.words.saveWordDetails(userId, snapshot, details);
    }
  }

  onUpdate({ type: 'progress', stage: 'loading_details', completed: 1, total: 1 });
  const ai = cachedAiSchema.safeParse(repositories.words.findWord(userId, snapshot.bookId, topicId).ai);
  let aiContent = ai.success ? ai.data.content : null;

  if (!aiContent) {
    onUpdate({ type: 'progress', stage: 'generating', completed: 0, total: 1 });
    const generated = await generate([details], signal);
    assertCurrent();
    const batch = z.object({ words: z.array(z.unknown()) }).safeParse(generated);

    if (!batch.success) {
      throw new RequestError(502, 'AI 返回的学习内容格式不正确，请重试');
    }

    const items = batch.data.words.filter((item) => {
      const identity = z.object({ topicId: z.number().int().positive() }).safeParse(item);

      return identity.success && identity.data.topicId === topicId;
    });
    const content = aiContentSchema.safeParse(items.length === 1 ? items[0] : null);

    if (!content.success) {
      throw new RequestError(502, 'AI 内容缺失、重复或格式无效，请重试');
    }

    onUpdate({ type: 'progress', stage: 'saving', completed: 0, total: 1 });
    repositories.words.saveWordAi(userId, snapshot, topicId, content.data);
    aiContent = content.data;
  }

  assertCurrent();
  const word = { topicId, details, aiContent };
  repositories.sessions.savePreparedWord(userId, snapshot, sessionId, word);
  onUpdate({ type: 'progress', stage: 'saving', completed: 1, total: 1 });
  onUpdate({ type: 'word_ready', word });

  return word;
}

export async function prepareWords(
  input: PreparationInput & { prepareTarget?: (sessionId: string, topicId: number) => Promise<PreparedWord> },
): Promise<PreparationResult> {
  const { userId, snapshot, repositories, signal, onUpdate } = input;
  signal.throwIfAborted();
  repositories.profiles.assertBook(userId, snapshot.bookId, snapshot.bookRevision);
  let selection = snapshot;

  if (!repositories.sessions.active(userId, snapshot.bookId) && !snapshot.wordOrder?.length && snapshot.dailyNew > 0) {
    const roadmap = await input.helper.getRoadmap(input.token, snapshot.bookId, signal);
    signal.throwIfAborted();
    repositories.profiles.assertBook(userId, snapshot.bookId, snapshot.bookRevision);
    const latestOrder = repositories.profiles.find(userId)?.wordOrder;
    selection = { ...snapshot, wordOrder: latestOrder ?? [...new Set(roadmap.map((word) => word.topic_id))] };
  }

  const session = repositories.sessions.start(userId, selection);
  const topicIds = session?.topicIds ?? [];
  const sessionId = session?.id ?? null;
  onUpdate({ type: 'selected', topicIds });

  if (!session) {
    return { sessionId, topicIds, succeeded: 0, failed: 0, complete: true, readyToStudy: false };
  }

  for (const word of session.words) {
    onUpdate({ type: 'word_ready', word });
  }

  const topicId = topicIds[session.currentIndex];
  let failed = 0;

  if (topicId !== undefined && !session.words[session.currentIndex]) {
    try {
      if (input.prepareTarget) {
        await input.prepareTarget(session.id, topicId);
      } else {
        await prepareWord({ ...input, sessionId: session.id, topicId });
      }
    } catch (error) {
      signal.throwIfAborted();
      repositories.profiles.assertBook(userId, snapshot.bookId, snapshot.bookRevision);

      if (error instanceof RequestError && [401, 409, 504].includes(error.status)) {
        throw error;
      }

      failed = 1;
      onUpdate({ type: 'word_error', topicId, message: error instanceof RequestError ? error.message : '学习资源准备失败，请重试' });
    }
  }

  const latest = repositories.sessions.current(userId, snapshot.bookId);
  signal.throwIfAborted();
  repositories.profiles.assertBook(userId, snapshot.bookId, snapshot.bookRevision);

  if (!latest || latest.id !== sessionId) {
    throw new RequestError(409, '准备批次已变化，请重新加载');
  }

  return {
    sessionId,
    topicIds,
    succeeded: latest.words.length,
    failed,
    complete: latest.words.length === topicIds.length,
    readyToStudy: latest.status === 'learning' && Boolean(latest.words[latest.currentIndex]),
  };
}
