import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createAgentServer, openRepositories } from '../src/bootstrap.js';
import { createWordGenerator } from '../src/modules/words/generator.js';
import type { AiContent } from '../src/modules/words/content.js';
import type { StudyAction } from '../src/modules/study/session.js';

const content = (): AiContent => ({
  commonMeanings: [{ partOfSpeech: 'v.', chinese: '避免' }],
  collocations: [
    {
      collocationId: 'usage-1',
      phrase: 'avoid doing something',
      chinese: '避免做某事',
      exampleEn: 'I avoid driving.',
      exampleCn: '我避免开车。',
    },
  ],
  exercises: [
    { collocationId: 'usage-1', chinese: '她避免晚上喝咖啡。', referenceEn: 'She avoids drinking coffee at night.', hint: '注意动词形式' },
  ],
});

function frames(text: string): Record<string, unknown>[] {
  return text.split('\n\n').flatMap((frame) => {
    const data = frame.split('\n').find((line) => line.startsWith('data: '));

    return data ? [JSON.parse(data.slice(6))] : [];
  });
}

async function listen(server: Server): Promise<URL> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  return new URL(`http://127.0.0.1:${address.port}/`);
}

async function fixture(t: TestContext, timeout = 2000) {
  const directory = mkdtempSync(join(tmpdir(), 'agent-preparation-'));
  const filename = join(directory, 'profile.sqlite');
  const repositories = openRepositories(filename);
  const database = new DatabaseSync(filename);
  repositories.profiles.selectBook(1, 77, '简介');
  repositories.books.save({ bookId: 77, name: '词书77', introduction: '简介' }, { rationale: '顺序', topicIds: [4, 2, 3, 1, 5, 6] });
  repositories.profiles.savePlan(1, 4, 5);
  const events = new EventEmitter();
  const state = {
    modelRequests: [] as { words: { topicId: number }[] }[],
    detailCalls: [] as number[],
    activeDetails: 0,
    maxDetails: 0,
    failDetails: new Set<number>(),
    mismatchedDetails: new Set<number>(),
    missingKeys: new Set<number>(),
    modelMode: 'success',
    partialIds: new Set<number>(),
    invalidIds: new Set<number>(),
    duplicateIds: new Set<number>(),
    authCode: 200,
    roadmapOptions: {} as Record<number, number[]>,
    roadmapIds: [1, 2, 3, 4, 5, 6],
    absentOptions: new Set<number>(),
  };
  const helper = createServer(async (request, response) => {
    const token = request.headers.access_token;
    const url = new URL(request.url ?? '/', 'http://fixture.test');
    response.setHeader('Content-Type', 'application/json');

    if (!['user-a', 'user-b'].includes(String(token))) {
      response.end(JSON.stringify({ code: 401 }));

      return;
    }

    let data: unknown;

    if (url.pathname === '/userInfoWithVip') {
      response.end(JSON.stringify({ code: state.authCode, data: { user: { id: token === 'user-a' ? 1 : 2 } } }));

      return;
    } else if (url.pathname === '/booksInfo') {
      data = { books_info: [77, 88].map((id) => ({ id, name: `词书${id}`, total_words_count: 6 })) };
    } else if (url.pathname === '/roadmap') {
      assert.equal(url.searchParams.get('bookId'), '77');
      data = state.roadmapIds
        .filter((id) => !state.missingKeys.has(id))
        .map((id) => ({
          topic_id: id,
          word_level_id: 900 + id,
          tag_id: id + 10,
          options: state.roadmapOptions[id] ?? [],
        }));
    } else if (url.pathname.startsWith('/word/')) {
      const id = Number(url.pathname.split('/').at(-1));
      const parent = Number(Object.keys(state.roadmapOptions).find((key) => state.roadmapOptions[Number(key)]?.includes(id))) || id;
      assert.equal(url.searchParams.get('bookId'), String(900 + parent));
      assert.equal(url.searchParams.get('tagId'), String(parent + 10));
      assert.equal(url.searchParams.get('channel'), 'STUDY');
      assert.equal(url.searchParams.get('withDict'), 'true');
      assert.equal(url.searchParams.get('withMedia'), 'false');
      state.detailCalls.push(id);
      state.maxDetails = Math.max(state.maxDetails, ++state.activeDetails);
      await delay(5);
      state.activeDetails--;

      if (state.failDetails.has(id)) {
        response.end(JSON.stringify({ code: 500 }));

        return;
      }

      if (state.absentOptions.has(id)) {
        response.end(JSON.stringify({ code: 200, data: { dict: null } }));

        return;
      }

      data = {
        dict: {
          word_basic_info: { topic_id: state.mismatchedDetails.has(id) ? 999 : id, word: `word${id}`, accent_usa_audio_uri: '/audio.mp3' },
          chn_means: [{ mean_type: 'v.', mean: '避免' }],
          sentences: [{ sentence: 'I avoid driving.', sentence_trans: '我避免开车。' }],
        },
      };
    } else {
      response.writeHead(404).end();

      return;
    }

    response.end(JSON.stringify({ code: 200, data }));
  });
  const helperUrl = await listen(helper);
  const model = createServer(async (request, response) => {
    const chunks: Buffer[] = [];

    for await (const chunk of request) {
      chunks.push(Buffer.from(chunk));
    }

    const body = JSON.parse(Buffer.concat(chunks).toString());
    assert.equal(body.stream, true);
    assert.deepEqual(body.response_format, { type: 'json_object' });
    const input = JSON.parse(body.messages[1].content);
    state.modelRequests.push(input);
    response.on('close', () => events.emit('model_closed'));
    events.emit('model_started');

    if (state.modelMode === 'error') {
      response.writeHead(503).end();

      return;
    }

    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk = (text: string, finish: string | null = null) =>
      response.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: text }, finish_reason: finish }],
        })}\n\n`,
      );

    if (state.modelMode === 'hold') {
      chunk('');
      await new Promise<void>((resolve) => events.once('release_model', resolve));
    }

    const words = input.words
      .filter((word: { topicId: number }) => !state.partialIds.has(word.topicId))
      .flatMap((word: { topicId: number }) => {
        const item = { topicId: word.topicId, ...content(), ...(state.invalidIds.has(word.topicId) ? { exercises: [] } : {}) };

        return state.duplicateIds.has(word.topicId) ? [item, item] : [item];
      });
    words.push({ topicId: 99999, ...content() });
    let output = JSON.stringify({ words });

    if (state.modelMode === 'bad_json') {
      output = output.slice(0, -3);
    }

    for (let offset = 0; offset < output.length; offset += 31) {
      chunk(output.slice(offset, offset + 31));
    }

    chunk('', state.modelMode === 'length' ? 'length' : 'stop');
    response.end('data: [DONE]\n\n');
  });
  const modelUrl = await listen(model);
  const agent = createAgentServer(helperUrl, repositories, {
    wordGenerator: createWordGenerator({ baseURL: new URL('v1/', modelUrl).href, apiKey: 'fixture', model: 'fixture' }),
    preparationTimeoutMs: timeout,
    heartbeatMs: 10,
  });
  const url = await listen(agent);
  t.after(async () => {
    for (const server of [agent, helper, model]) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    database.close();
    repositories.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const request = (path: string, body?: unknown, token = 'user-a', signal?: AbortSignal) =>
    fetch(new URL(`api/learning-agent/profile${path}`, url), {
      method: body ? (path === '/plan' || path === '/book' ? 'PUT' : 'POST') : 'GET',
      headers: { access_token: token },
      body: body ? JSON.stringify(body) : undefined,
      signal,
    });
  const prepare = (signal?: AbortSignal, body: unknown = { bookId: 77, bookRevision: 1 }, token = 'user-a') =>
    request('/prepare-words', body, token, signal);
  const seed = (userId: number, bookId: number, topicId: number, count: number) =>
    database
      .prepare(
        `
    INSERT INTO user_agent_word_learning (user_id, book_id, topic_id, word, learning_count, error_count, created_at, updated_at)
    VALUES (?, ?, ?, 'seed', ?, 3, 'original-created', 'original-updated')
  `,
      )
      .run(userId, bookId, topicId, count);

  const prepareWord = (topicId: number, signal?: AbortSignal, bookRevision = repositories.profiles.find(1)!.bookRevision) =>
    request('/study-session/prepare-word', { sessionId: repositories.sessions.current(1, 77)!.id, bookRevision, topicId }, 'user-a', signal);

  return { state, repositories, database, request, prepare, prepareWord, seed, events };
}

function finishCurrent(f: Awaited<ReturnType<typeof fixture>>) {
  let session = f.repositories.sessions.current(1, 77)!;
  const context = () => ({
    sessionId: session.id,
    bookRevision: f.repositories.profiles.find(1)!.bookRevision,
    expectedRevision: session.revision,
    actionId: randomUUID(),
  });
  const act = (action: object) => {
    session = f.repositories.sessions.action(1, { ...context(), ...action } as StudyAction);
  };
  act({ type: 'next' });
  act({ type: 'next' });
  act({ type: 'spell', answer: session.words[session.currentIndex]!.details.word });
  const command = { ...context(), answers: { 'usage-1': 'She avoids drinking coffee at night.' } };
  const grading = f.repositories.sessions.beginGrade(1, command);
  session = f.repositories.sessions.finishGrade(1, command, grading.session.revision, {
    results: [{ collocationId: 'usage-1', grade: 'perfect', feedback: '正确', suggestedEn: 'She avoids drinking coffee at night.' }],
  });
  act({ type: 'next' });
  act({ type: 'skip', reason: 'missing_resource' });

  return session;
}

test('selects the whole fixed batch but loads and generates only the first word', async (t) => {
  const f = await fixture(t);
  f.seed(1, 77, 2, 1);
  f.seed(1, 88, 4, 1);
  f.seed(2, 77, 3, 1);
  f.seed(1, 77, 4, 0);
  const result = frames(await (await f.prepare()).text());
  assert.deepEqual(result[0], { type: 'selected', topicIds: [4, 3, 1, 5] });
  assert.deepEqual(result.at(-1), {
    type: 'done', sessionId: result.at(-1)?.sessionId, topicIds: [4, 3, 1, 5],
    succeeded: 1, failed: 0, complete: false, readyToStudy: true,
  });
  assert.deepEqual(f.state.detailCalls, [4]);
  assert.deepEqual(f.state.modelRequests.map((input) => input.words.map((word) => word.topicId)), [[4]]);
  assert.equal(f.repositories.sessions.current(1, 77)?.status, 'learning');
  const row = f.database.prepare('SELECT * FROM user_agent_word_learning WHERE user_id = 1 AND book_id = 77 AND topic_id = 4').get();
  assert.equal(row?.learning_count, 0);
  assert.equal(row?.error_count, 3);
  assert.equal(row?.created_at, 'original-created');
  assert.equal(f.database.prepare('SELECT count(*) AS n FROM user_agent_word_learning WHERE topic_id = 99999').get()?.n, 0);
  const ready = result.find((event) => event.type === 'word_ready')?.word as { details: { audioUs: string; accentUk: string } };
  assert.equal(ready.details.audioUs, 'https://7n.bczcdn.com/audio.mp3');
  assert.equal(ready.details.accentUk, '');
  const restored = frames(await (await f.prepare()).text());
  assert.equal(restored.filter((event) => event.type === 'word_ready').length, 1);
  assert.equal(restored.at(-1)?.readyToStudy, true);
  assert.equal(f.state.detailCalls.length, 1);
  assert.equal(f.state.modelRequests.length, 1);
});

test('prepares only the next word, preserves action revisions, and reuses prepared content', async (t) => {
  const f = await fixture(t);
  await (await f.prepare()).text();
  const before = f.repositories.sessions.current(1, 77)!;
  const result = frames(await (await f.prepareWord(2)).text());
  assert.equal(result.at(-1)?.sessionId, before.id);
  assert.equal((result.at(-1)?.word as { topicId: number }).topicId, 2);
  const after = f.repositories.sessions.current(1, 77)!;
  assert.deepEqual(after.words.map((word) => word.topicId), [4, 2]);
  assert.equal(after.revision, before.revision);
  assert.equal(after.stage, before.stage);
  assert.deepEqual(f.state.modelRequests.map((input) => input.words.map((word) => word.topicId)), [[4], [2]]);
  await (await f.prepareWord(2)).text();
  assert.equal(f.state.modelRequests.length, 2);
  assert.equal((await f.prepareWord(3)).status, 409);
  assert.equal(f.repositories.words.learnedCount(1, 77), 0);
});

test('waits for an unprepared current word and never completes the batch early', async (t) => {
  const f = await fixture(t);
  f.repositories.profiles.savePlan(1, 2, 0);
  await (await f.prepare()).text();
  const waiting = finishCurrent(f);
  assert.equal(waiting.currentIndex, 1);
  assert.equal(waiting.status, 'preparing');
  assert.equal(waiting.stage, 'basic');
  assert.equal(f.repositories.words.learnedCount(1, 77), 1);
  await (await f.prepareWord(2)).text();
  const ready = f.repositories.sessions.current(1, 77)!;
  assert.equal(ready.status, 'learning');
  assert.equal(ready.revision, waiting.revision + 1);
  assert.equal(ready.spellingMask.length, 'word2'.length);
  assert.deepEqual(Object.keys(ready.translations), ['usage-1']);
  assert.equal(finishCurrent(f).status, 'completed');
  assert.equal(f.repositories.words.learnedCount(1, 77), 2);
});

test('resuming preparation emits the ready prefix before loading the waiting current word', async (t) => {
  const f = await fixture(t);
  await (await f.prepare()).text();
  finishCurrent(f);
  const result = frames(await (await f.prepare()).text());
  assert.equal((result[1]?.word as { topicId: number }).topicId, 4);
  assert.deepEqual(result.filter((event) => event.type === 'word_ready').map((event) => (event.word as { topicId: number }).topicId), [4, 2]);
  assert.equal(result.at(-1)?.succeeded, 2);
  assert.equal(result.at(-1)?.failed, 0);
  assert.equal(result.at(-1)?.readyToStudy, true);
  assert.deepEqual(f.state.detailCalls, [4, 2]);
});

test('first word failures retain the fixed batch and retry only the failed word', async (t) => {
  for (const issue of ['missing', 'duplicate', 'invalid']) {
    await t.test(issue, async (t) => {
      const f = await fixture(t);
      const ids = issue === 'missing' ? f.state.partialIds : issue === 'duplicate' ? f.state.duplicateIds : f.state.invalidIds;
      ids.add(4);
      const result = frames(await (await f.prepare()).text());
      assert.equal(result.at(-1)?.failed, 1);
      assert.equal(result.at(-1)?.succeeded, 0);
      assert.equal(result.at(-1)?.readyToStudy, false);
      assert.equal(f.repositories.sessions.current(1, 77)?.status, 'preparing');
      ids.clear();
      assert.equal(frames(await (await f.prepare()).text()).at(-1)?.readyToStudy, true);
      assert.deepEqual(f.state.detailCalls, [4]);
      assert.deepEqual(f.state.modelRequests.map((input) => input.words.map((word) => word.topicId)), [[4], [4]]);
    });
  }
});

test('detail failures validate word identity, never replace the word and retry in place', async (t) => {
  for (const issue of ['failure', 'mismatch', 'missing_key']) {
    await t.test(issue, async (t) => {
      const f = await fixture(t);
      const ids = issue === 'failure' ? f.state.failDetails : issue === 'mismatch' ? f.state.mismatchedDetails : f.state.missingKeys;
      ids.add(4);
      assert.equal(frames(await (await f.prepare()).text()).at(-1)?.failed, 1);
      assert.equal(f.state.modelRequests.length, 0);
      ids.clear();
      assert.equal(frames(await (await f.prepare()).text()).at(-1)?.readyToStudy, true);
      assert.deepEqual(f.state.modelRequests[0]?.words.map((word) => word.topicId), [4]);
    });
  }
});

test('invalid JSON, truncation and model errors retain details without unchecked AI', async (t) => {
  for (const mode of ['bad_json', 'length', 'error']) {
    await t.test(mode, async (t) => {
      const f = await fixture(t);
      f.state.modelMode = mode;
      assert.equal(frames(await (await f.prepare()).text()).at(-1)?.failed, 1);
      assert.equal(f.database.prepare('SELECT count(*) AS n FROM user_agent_word_learning WHERE last_ai_content IS NOT NULL').get()?.n, 0);
      f.state.modelMode = 'success';
      assert.equal(frames(await (await f.prepare()).text()).at(-1)?.readyToStudy, true);
      assert.deepEqual(f.state.detailCalls, [4]);
    });
  }
});

test('a failed next-word prefetch returns error and does not disturb current learning', async (t) => {
  const f = await fixture(t);
  await (await f.prepare()).text();
  const before = f.repositories.sessions.current(1, 77)!;
  f.state.modelMode = 'error';
  const failed = frames(await (await f.prepareWord(2)).text());
  assert.equal(failed.at(-1)?.type, 'error');
  assert.equal(failed.at(-1)?.code, 502);
  assert.deepEqual(f.repositories.sessions.current(1, 77), before);
  f.state.modelMode = 'success';
  await (await f.prepareWord(2)).text();
  assert.deepEqual(f.state.detailCalls, [4, 2]);
});

test('duplicate initial requests share one job and one cancellation keeps other subscribers alive', async (t) => {
  const f = await fixture(t);
  f.state.modelMode = 'hold';
  const controller = new AbortController();
  const started = once(f.events, 'model_started');
  const first = await f.prepare(controller.signal);
  await started;
  const firstReading = first.text();
  const second = await f.prepare();
  const secondReading = second.text();
  controller.abort();
  await assert.rejects(firstReading);
  assert.equal(f.state.modelRequests.length, 1);
  f.events.emit('release_model');
  assert.equal(frames(await secondReading).at(-1)?.readyToStudy, true);
  assert.equal(f.repositories.sessions.current(1, 77)?.words.length, 1);
});

test('duplicate next-word requests share one job and do not prepare further words', async (t) => {
  const f = await fixture(t);
  await (await f.prepare()).text();
  f.state.modelMode = 'hold';
  const started = once(f.events, 'model_started');
  const first = await f.prepareWord(2);
  await started;
  const firstReading = first.text();
  const second = await f.prepareWord(2);
  const secondReading = second.text();
  assert.equal(f.state.modelRequests.length, 2);
  const cached = frames(await (await f.prepareWord(4)).text());
  assert.equal((cached.at(-1)?.word as { topicId: number }).topicId, 4);
  assert.equal(f.state.modelRequests.length, 2);
  f.events.emit('release_model');
  assert.equal(frames(await firstReading).at(-1)?.type, 'done');
  assert.equal(frames(await secondReading).at(-1)?.type, 'done');
  assert.deepEqual(f.state.detailCalls, [4, 2]);
});

test('freezes batch changes across shared route updates and resumes after a book switch', async (t) => {
  const f = await fixture(t);
  f.state.modelMode = 'hold';
  const started = once(f.events, 'model_started');
  const response = await f.prepare();
  await started;
  const reading = response.text();
  assert.equal((await f.request('/learning-route', { bookId: 77, bookRevision: 1 })).status, 404);
  assert.equal((await f.request('/plan', { dailyNew: 2, dailyReview: 5 })).status, 200);
  f.repositories.books.save({ bookId: 77, name: '词书77', introduction: '简介' }, { rationale: '新顺序', topicIds: [1, 2, 3, 4] });
  assert.deepEqual(f.repositories.sessions.active(1, 77)?.topicIds, [4, 2, 3, 1]);
  const snapshot = f.repositories.profiles.find(1)!;
  await f.request('/book', { bookId: 88 });
  assert.equal(frames(await reading).at(-1)?.code, 409);
  assert.throws(() => f.repositories.words.saveWordAi(1, snapshot, 4, content()), /已变化/);
  await f.request('/book', { bookId: 77 });
  f.state.modelMode = 'success';
  const restored = frames(await (await f.prepare(undefined, { bookId: 77, bookRevision: 3 })).text());
  assert.deepEqual(restored[0]?.topicIds, [4, 2, 3, 1]);
  assert.equal(restored.at(-1)?.succeeded, 1);
  assert.equal(f.database.prepare('SELECT count(*) AS n FROM user_agent_word_learning WHERE book_id = 88').get()?.n, 0);
});

test('timeout sends heartbeats and the final subscriber cancellation stops the model without saving AI', async (t) => {
  const f = await fixture(t, 150);
  f.state.modelMode = 'hold';
  const response = await f.prepare();
  const text = await response.text();
  assert.match(text, /: heartbeat/);
  assert.equal(frames(text).at(-1)?.code, 504);
  const controller = new AbortController();
  const started = once(f.events, 'model_started');
  const cancelled = await f.prepare(controller.signal);
  await started;
  const closed = once(f.events, 'model_closed');
  const reading = cancelled.text();
  controller.abort();
  await assert.rejects(reading);
  await closed;
  assert.equal(f.database.prepare('SELECT count(*) AS n FROM user_agent_word_learning WHERE last_ai_content IS NOT NULL').get()?.n, 0);
});

test('validates plans, ownership, session identity, topic window and book versions', async (t) => {
  const f = await fixture(t);
  for (const body of [
    { dailyNew: -1, dailyReview: 5 }, { dailyNew: 1.5, dailyReview: 5 },
    { dailyNew: '2', dailyReview: 5 }, { dailyNew: 2, dailyReview: 5, userId: 2 },
  ]) {
    assert.equal((await f.request('/plan', body)).status, 400);
  }

  const session = f.repositories.sessions.start(1, f.repositories.profiles.find(1)!)!;
  assert.equal((await f.prepareWord(2)).status, 409);
  await (await f.prepare()).text();
  assert.equal((await f.prepareWord(3)).status, 409);
  assert.equal((await f.prepareWord(999)).status, 409);
  assert.equal((await f.prepareWord(2, undefined, 0)).status, 409);
  f.repositories.profiles.selectBook(2, 77, '另一个账号');
  assert.equal((await f.request('/study-session/prepare-word', { sessionId: session.id, bookRevision: 1, topicId: 2 }, 'user-b')).status, 404);
  assert.equal((await f.request('/study-session/prepare-word', { sessionId: randomUUID(), bookRevision: 1, topicId: 2 })).status, 404);
  assert.equal((await f.request('/study-session/prepare-word', { sessionId: session.id, bookRevision: 1, topicId: 2, userId: 1 })).status, 400);
  assert.equal((await f.prepare(undefined, { bookId: 77, bookRevision: 1, topicIds: [1] })).status, 400);
  const other = await f.prepare(undefined, undefined, 'user-b');
  assert.equal(other.status, 200);
  const otherResult = frames(await other.text()).at(-1);
  assert.equal(otherResult?.readyToStudy, true);
  assert.notEqual(otherResult?.sessionId, session.id);
  assert.equal((await f.request('/plan', { dailyNew: 12, dailyReview: 0 })).status, 200);
  assert.equal((await f.request('/book', { bookId: 88 })).status, 200);
  assert.equal(f.repositories.profiles.find(1)?.dailyNew, 12);
  assert.equal(f.repositories.profiles.find(1)?.dailyReview, 0);
});

test('zero daily new and exhausted routes finish without loading resources', async (t) => {
  const f = await fixture(t);
  f.repositories.profiles.savePlan(1, 0, 5);
  assert.deepEqual(frames(await (await f.prepare()).text()).at(-1), {
    type: 'done', sessionId: null, topicIds: [], succeeded: 0, failed: 0, complete: true, readyToStudy: false,
  });
  f.repositories.profiles.savePlan(1, 100, 5);

  for (const id of [1, 2, 3, 4, 5, 6]) {
    f.seed(1, 77, id, 1);
  }

  assert.deepEqual(frames(await (await f.prepare()).text()).at(-1)?.topicIds, []);
  assert.equal(f.state.modelRequests.length, 0);
});

test('only confirmed authentication errors become 401', async (t) => {
  const f = await fixture(t);
  for (const [code, status] of [[401, 401], [403, 403], [500, 502]]) {
    f.state.authCode = code!;
    assert.equal((await f.prepare()).status, status);
  }

  assert.equal(f.state.modelRequests.length, 0);
});

test('repairs invalid caches and retains valid AI when only supplementary details change', async (t) => {
  const f = await fixture(t);
  f.state.partialIds.add(4);
  await (await f.prepare()).text();
  const details = f.repositories.words.findWord(1, 77, 4).details as Record<string, unknown>;
  f.database.prepare('UPDATE user_agent_word_learning SET word_details = ?, last_ai_content = ? WHERE topic_id = 4')
    .run(JSON.stringify({ ...details, version: 1 }), JSON.stringify({ version: 2, content: content() }));
  const result = frames(await (await f.prepare()).text());
  assert.equal(result.at(-1)?.readyToStudy, true);
  assert.equal(f.state.detailCalls.length, 2);
  assert.equal(f.state.modelRequests.length, 1);
});

test('database failures retain details and retry the same word independently', async (t) => {
  const f = await fixture(t);
  f.database.exec(`CREATE TRIGGER fail_one_ai BEFORE UPDATE OF last_ai_content ON user_agent_word_learning
    WHEN NEW.topic_id = 4 AND NEW.last_ai_content IS NOT NULL BEGIN SELECT RAISE(FAIL, 'fixture failure'); END;`);
  assert.equal(frames(await (await f.prepare()).text()).at(-1)?.failed, 1);
  f.database.exec('DROP TRIGGER fail_one_ai');
  assert.equal(frames(await (await f.prepare()).text()).at(-1)?.readyToStudy, true);
  assert.deepEqual(f.state.detailCalls, [4]);
});

test('option resources retry only missing distractors and never create learning records', async (t) => {
  const f = await fixture(t);
  f.state.roadmapOptions[4] = [91, 91, 4, 92];
  f.state.failDetails.add(92);
  assert.equal(frames(await (await f.prepare()).text()).at(-1)?.failed, 1);
  assert.equal(f.state.detailCalls.filter((id) => id === 91).length, 1);
  f.state.failDetails.clear();
  f.state.absentOptions.add(92);
  assert.equal(frames(await (await f.prepare()).text()).at(-1)?.readyToStudy, true);
  assert.equal(f.state.maxDetails, 1);
  assert.equal(f.state.detailCalls.filter((id) => id === 91).length, 1);
  assert.equal(f.state.detailCalls.filter((id) => id === 4).length, 1);
  const details = f.repositories.words.findWord(1, 77, 4).details as { options: { topicId: number }[]; unavailableOptionIds: number[] };
  assert.deepEqual(details.options.map((item) => item.topicId), [91]);
  assert.deepEqual(details.unavailableOptionIds, [92]);
  assert.equal(f.database.prepare('SELECT count(*) AS n FROM user_agent_word_learning WHERE topic_id >= 91').get()?.n, 0);
});

test('unplanned books learn in original roadmap order with stable deduplication and learned-word filtering', async (t) => {
  const f = await fixture(t);
  f.database.prepare('DELETE FROM agent_book WHERE book_id = 77').run();
  f.state.roadmapIds = [3, 1, 3, 2, 6, 4, 5];
  f.seed(1, 77, 2, 1);
  f.seed(2, 77, 3, 1);
  f.seed(1, 88, 1, 1);
  const result = frames(await (await f.prepare()).text());
  assert.deepEqual(result[0]?.topicIds, [3, 1, 6, 4]);
  assert.equal(result.at(-1)?.readyToStudy, true);
  assert.deepEqual(f.state.detailCalls, [3]);
  assert.equal(f.repositories.profiles.find(1)?.wordOrder, null);
  assert.equal(f.repositories.books.find(77), null);
});

test('shared route updates preserve an active batch and apply to the next batch', async (t) => {
  const f = await fixture(t);
  f.repositories.profiles.savePlan(1, 1, 5);
  const first = frames(await (await f.prepare()).text());
  assert.deepEqual(first[0]?.topicIds, [4]);
  f.repositories.books.save({ bookId: 77, name: '词书77', introduction: '简介' }, { rationale: '新路线', topicIds: [6, 5, 4, 3, 2, 1] });
  const resumed = frames(await (await f.prepare()).text());
  assert.deepEqual(resumed[0]?.topicIds, [4]);
  assert.equal(resumed.at(-1)?.sessionId, first.at(-1)?.sessionId);
  assert.equal(finishCurrent(f).status, 'completed');
  const next = frames(await (await f.prepare()).text());
  assert.deepEqual(next[0]?.topicIds, [6]);
  assert.notEqual(next.at(-1)?.sessionId, first.at(-1)?.sessionId);
  assert.equal(next.at(-1)?.readyToStudy, true);
});
