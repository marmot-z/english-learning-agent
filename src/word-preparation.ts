import { z } from 'zod';
import { createHelperClient } from './helper-client.js';
import type { PreparationSnapshot, ProfileRepository } from './profile-repository.js';
import { RequestError } from './request-error.js';
import { aiContentSchema, cachedAiSchema, wordDetailsSchema } from './word-content.js';
import type { PreparationResult, PreparationUpdate, PreparedWord, TopicKey, WordDetails, WordGenerator } from './word-content.js';

const keyOf = (key: TopicKey) => `${key.topic_id}:${key.word_level_id}:${key.tag_id}`;

export async function prepareWords(input: {
  userId: number;
  token: string;
  snapshot: PreparationSnapshot;
  profiles: ProfileRepository;
  helper: ReturnType<typeof createHelperClient>;
  generate: WordGenerator;
  signal: AbortSignal;
  onUpdate: (event: PreparationUpdate) => void;
}): Promise<PreparationResult> {
  const { userId, token, snapshot, profiles, helper, generate, signal, onUpdate } = input;
  const assertCurrent = () => {
    signal.throwIfAborted();
    profiles.assertPreparationCurrent(userId, snapshot);
  };
  assertCurrent();
  const session = profiles.sessions.start(userId, snapshot);
  const topicIds = session?.topicIds ?? [];
  const sessionId = session?.id ?? null;
  onUpdate({ type: 'selected', topicIds });
  let succeeded = 0;
  const ready = new Map<number, PreparedWord>();

  if (!topicIds.length) {
    return { sessionId, topicIds, succeeded: 0, failed: 0, complete: true };
  }

  if (session?.status === 'learning') {
    for (const word of session.words) {
      onUpdate({ type: 'word_ready', word });
    }

    return { sessionId, topicIds, succeeded: topicIds.length, failed: 0, complete: true };
  }

  onUpdate({ type: 'progress', stage: 'loading_details', completed: 0, total: topicIds.length });
  const roadmap = await helper.getRoadmap(token, snapshot.bookId, signal);
  assertCurrent();
  const keys = new Map<number, (typeof roadmap)[number]>();
  const ambiguous = new Set<number>();

  for (const key of roadmap) {
    const previous = keys.get(key.topic_id);

    if (previous && keyOf(previous) !== keyOf(key)) {
      ambiguous.add(key.topic_id);
    }

    keys.set(key.topic_id, key);
  }

  const pending = new Map<number, WordDetails>();
  let cursor = 0;
  let loaded = 0;

  async function load(): Promise<void> {
    while (cursor < topicIds.length) {
      const topicId = topicIds[cursor++];

      if (topicId === undefined) {
        return;
      }

      try {
        assertCurrent();
        const key = keys.get(topicId);

        if (!key || ambiguous.has(topicId)) {
          throw new RequestError(502, '路线中的单词缺少唯一的词书资料，请重新检查路线');
        }

        const cached = profiles.findWord(userId, snapshot.bookId, topicId);
        const parsed = wordDetailsSchema.safeParse(cached.details);
        const reusable = parsed.success && parsed.data.topicId === topicId && keyOf(parsed.data.topicKey) === keyOf(key);
        const details = reusable ? parsed.data : await helper.getWordDetails(token, key, signal);
        assertCurrent();

        if (!reusable) {
          profiles.saveWordDetails(userId, snapshot, details);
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
            // Each worker awaits its option request, sharing the same three-worker ceiling.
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
            profiles.saveWordDetails(userId, snapshot, details);
          }
        }

        const ai = cachedAiSchema.safeParse(profiles.findWord(userId, snapshot.bookId, topicId).ai);

        if (ai.success) {
          succeeded++;
          const word = { topicId, details, aiContent: ai.data.content };
          ready.set(topicId, word);
          onUpdate({ type: 'word_ready', word });
        } else {
          pending.set(topicId, details);
        }
      } catch (error) {
        assertCurrent();

        if (error instanceof RequestError && [401, 409].includes(error.status)) {
          throw error;
        }

        onUpdate({ type: 'word_error', topicId, message: error instanceof RequestError ? error.message : '单词资料加载失败，请重试' });
      }

      onUpdate({ type: 'progress', stage: 'loading_details', completed: ++loaded, total: topicIds.length });
    }
  }

  // Settle all workers before releasing the account lock, even when authentication fails in one worker.
  const workers = await Promise.allSettled(Array.from({ length: Math.min(3, topicIds.length) }, () => load()));
  const failure = workers.find((worker) => worker.status === 'rejected');

  if (failure?.status === 'rejected') {
    throw failure.reason;
  }

  assertCurrent();

  if (pending.size) {
    const words = topicIds.flatMap((id) => {
      const details = pending.get(id);

      return details ? [details] : [];
    });
    onUpdate({ type: 'progress', stage: 'generating', completed: 0, total: words.length });
    let items: unknown[];

    try {
      const generated = await generate(words, signal);
      assertCurrent();
      const batch = z.object({ words: z.array(z.unknown()) }).safeParse(generated);

      if (!batch.success) {
        throw new RequestError(502, 'AI 返回的批量内容格式不正确，请重试');
      }

      items = batch.data.words;
    } catch (error) {
      assertCurrent();

      for (const details of words) {
        onUpdate({
          type: 'word_error',
          topicId: details.topicId,
          message: error instanceof RequestError ? error.message : 'AI 内容生成失败，请重试',
        });
      }

      return { sessionId, topicIds, succeeded, failed: topicIds.length - succeeded, complete: false };
    }

    const byId = new Map<number, unknown[]>();

    for (const item of items) {
      const identity = z.object({ topicId: z.number().int().positive() }).safeParse(item);

      if (identity.success && pending.has(identity.data.topicId)) {
        const id = identity.data.topicId;
        byId.set(id, [...(byId.get(id) ?? []), item]);
      }
    }

    onUpdate({ type: 'progress', stage: 'saving', completed: 0, total: words.length });
    let saved = 0;

    for (const details of words) {
      assertCurrent();
      const matches = byId.get(details.topicId) ?? [];
      const content = aiContentSchema.safeParse(matches.length === 1 ? matches[0] : null);

      if (!content.success) {
        onUpdate({ type: 'word_error', topicId: details.topicId, message: 'AI 内容缺失、重复或格式无效，请重试' });
      } else {
        try {
          profiles.saveWordAi(userId, snapshot, details.topicId, content.data);
          succeeded++;
          const word = { topicId: details.topicId, details, aiContent: content.data };
          ready.set(details.topicId, word);
          onUpdate({ type: 'word_ready', word });
        } catch {
          assertCurrent();
          onUpdate({ type: 'word_error', topicId: details.topicId, message: '学习内容保存失败，请重试' });
        }
      }

      onUpdate({ type: 'progress', stage: 'saving', completed: ++saved, total: words.length });
    }
  }

  assertCurrent();

  if (succeeded === topicIds.length && sessionId) {
    profiles.sessions.ready(
      userId,
      snapshot,
      sessionId,
      topicIds.flatMap((id) => {
        const word = ready.get(id);

        return word ? [word] : [];
      }),
    );
  }

  return { sessionId, topicIds, succeeded, failed: topicIds.length - succeeded, complete: succeeded === topicIds.length };
}
