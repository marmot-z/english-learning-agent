import assert from 'node:assert/strict';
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
import { createAgentServer } from '../src/agent-server.js';
import { openProfileRepository } from '../src/profile-repository.js';
import { createWordGenerator } from '../src/word-generator.js';
import type { AiContent } from '../src/word-content.js';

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
  const profiles = openProfileRepository(filename);
  const database = new DatabaseSync(filename);
  profiles.selectBook(1, 77, '简介');
  profiles.saveLearningRoute(1, 77, 1, '顺序', [4, 2, 3, 1, 5, 6]);
  profiles.savePlan(1, 4, 5);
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
      data = [1, 2, 3, 4, 5, 6]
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
      chunk('{"words":[');

      return;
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
  const agent = createAgentServer(helperUrl, profiles, {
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
    profiles.close();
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

  return { state, profiles, database, request, prepare, seed, events };
}

test('selects in route order, isolates learned records, loads at most three details and uses one batch model call', async (t) => {
  const f = await fixture(t);
  f.seed(1, 77, 2, 1);
  f.seed(1, 88, 4, 1);
  f.seed(2, 77, 3, 1);
  f.seed(1, 77, 1, 0);
  const result = frames(await (await f.prepare()).text());
  assert.deepEqual(result[0], { type: 'selected', topicIds: [4, 3, 1, 5] });
  assert.deepEqual(result.at(-1), {
    type: 'done',
    sessionId: result.at(-1)?.sessionId,
    topicIds: [4, 3, 1, 5],
    succeeded: 4,
    failed: 0,
    complete: true,
  });
  assert.equal(f.state.maxDetails, 3);
  assert.deepEqual(
    f.state.modelRequests.map((input) => input.words.map((word) => word.topicId)),
    [[4, 3, 1, 5]],
  );
  const row = f.database.prepare('SELECT * FROM user_agent_word_learning WHERE user_id = 1 AND book_id = 77 AND topic_id = 1').get();
  assert.equal(row?.learning_count, 0);
  assert.equal(row?.error_count, 3);
  assert.equal(row?.created_at, 'original-created');
  assert.notEqual(row?.updated_at, 'original-updated');
  assert.equal(f.database.prepare('SELECT count(*) AS n FROM user_agent_word_learning WHERE topic_id = 99999').get()?.n, 0);
  const ready = result.find((event) => event.type === 'word_ready')?.word as { details: { audioUs: string; accentUk: string } };
  assert.equal(ready.details.audioUs, 'https://7n.bczcdn.com/audio.mp3');
  assert.equal(ready.details.accentUk, '');
  const calls = f.state.detailCalls.length;
  assert.equal(frames(await (await f.prepare()).text()).at(-1)?.complete, true);
  assert.equal(f.state.detailCalls.length, calls);
  assert.equal(f.state.modelRequests.length, 1);
});

test('preserves valid items and retries only missing, duplicated or invalid AI items without replacement', async (t) => {
  const f = await fixture(t);
  f.state.partialIds.add(2);
  f.state.invalidIds.add(3);
  f.state.duplicateIds.add(1);
  const first = frames(await (await f.prepare()).text());
  assert.deepEqual(first.at(-1), {
    type: 'done',
    sessionId: first.at(-1)?.sessionId,
    topicIds: [4, 2, 3, 1],
    succeeded: 1,
    failed: 3,
    complete: false,
  });
  assert.equal(first.filter((event) => event.type === 'word_error').length, 3);
  f.state.partialIds.clear();
  f.state.invalidIds.clear();
  f.state.duplicateIds.clear();
  assert.equal(frames(await (await f.prepare()).text()).at(-1)?.complete, true);
  assert.deepEqual(
    f.state.modelRequests[1]?.words.map((word) => word.topicId),
    [2, 3, 1],
  );
  assert.equal(f.state.detailCalls.length, 4);
});

test('keeps detail failures in place, validates returned identity, and reuses other successful words', async (t) => {
  const f = await fixture(t);
  f.state.failDetails.add(2);
  f.state.mismatchedDetails.add(3);
  f.state.missingKeys.add(1);
  assert.equal(frames(await (await f.prepare()).text()).at(-1)?.failed, 3);
  assert.deepEqual(
    f.state.modelRequests[0]?.words.map((word) => word.topicId),
    [4],
  );
  f.state.failDetails.clear();
  f.state.mismatchedDetails.clear();
  f.state.missingKeys.clear();
  assert.equal(frames(await (await f.prepare()).text()).at(-1)?.complete, true);
  assert.deepEqual(
    f.state.modelRequests[1]?.words.map((word) => word.topicId),
    [2, 3, 1],
  );
});

test('invalid JSON, truncation and model failures retain details and never persist unchecked AI content', async (t) => {
  for (const mode of ['bad_json', 'length', 'error']) {
    await t.test(mode, async (t) => {
      const f = await fixture(t);
      f.state.modelMode = mode;
      assert.equal(frames(await (await f.prepare()).text()).at(-1)?.failed, 4);
      assert.equal(f.database.prepare('SELECT count(*) AS n FROM user_agent_word_learning WHERE last_ai_content IS NOT NULL').get()?.n, 0);
      assert.equal(f.state.modelRequests.length, 1);
      f.state.modelMode = 'success';
      assert.equal(frames(await (await f.prepare()).text()).at(-1)?.complete, true);
      assert.equal(f.state.detailCalls.length, 4);
    });
  }
});

test('persists account plans, retains them on book switch, and validates all inputs', async (t) => {
  const f = await fixture(t);
  for (const body of [
    { dailyNew: -1, dailyReview: 5 },
    { dailyNew: 1.5, dailyReview: 5 },
    { dailyNew: '2', dailyReview: 5 },
    { dailyNew: 2, dailyReview: 5, userId: 2 },
  ]) {
    assert.equal((await f.request('/plan', body)).status, 400);
  }

  assert.equal((await f.request('/plan', { dailyNew: 12, dailyReview: 0 })).status, 200);
  assert.equal((await (await f.request('')).json()).data.dailyNew, 12);
  assert.equal((await f.request('/book', { bookId: 88 })).status, 200);
  assert.equal(f.profiles.find(1)?.dailyNew, 12);
  assert.equal(f.profiles.find(1)?.dailyReview, 0);
  assert.equal((await f.prepare(undefined, { bookId: 77, bookRevision: 1 })).status, 409);
  assert.equal((await f.prepare(undefined, { bookId: 88, bookRevision: 2, topicIds: [1] })).status, 400);
  assert.equal((await f.prepare(undefined, undefined, 'user-b')).status, 409);
  assert.equal(f.state.modelRequests.length, 0);
});

test('zero daily new and exhausted routes return empty completion without loading resources or AI', async (t) => {
  const f = await fixture(t);
  f.profiles.savePlan(1, 0, 5);
  assert.deepEqual(frames(await (await f.prepare()).text()).at(-1), {
    type: 'done',
    sessionId: null,
    topicIds: [],
    succeeded: 0,
    failed: 0,
    complete: true,
  });
  f.profiles.savePlan(1, 100, 5);
  assert.equal(frames(await (await f.prepare()).text()).at(-1)?.succeeded, 6);

  f.database.prepare('UPDATE user_agent_word_learning SET learning_count = 1 WHERE user_id = 1 AND book_id = 77').run();
  f.database.prepare("UPDATE user_agent_study_session SET status = 'completed'").run();
  assert.deepEqual(frames(await (await f.prepare()).text()).at(-1)?.topicIds, []);
  assert.equal(f.state.modelRequests.length, 1);
});

test('preparation is exclusive, freezes the batch across plan changes, and resumes after switching books', async (t) => {
  const f = await fixture(t);
  f.state.modelMode = 'hold';
  const started = once(f.events, 'model_started');
  const response = await f.prepare();
  await started;
  const old = response.text();
  assert.equal((await f.prepare()).status, 409);
  assert.equal((await f.request('/learning-route', { bookId: 77, bookRevision: 1 })).status, 409);
  assert.equal((await f.request('/plan', { dailyNew: 2, dailyReview: 5 })).status, 200);
  assert.deepEqual(f.profiles.sessions.active(1, 77)?.topicIds, [4, 2, 3, 1]);
  await f.request('/book', { bookId: 88 });
  assert.equal(frames(await old).at(-1)?.code, 409);
  await f.request('/book', { bookId: 77 });
  f.state.modelMode = 'success';
  assert.equal(frames(await (await f.prepare(undefined, { bookId: 77, bookRevision: 3 })).text()).at(-1)?.succeeded, 4);
});

test('book switching aborts old preparation and snapshot checks reject stale route or plan writes', async (t) => {
  const f = await fixture(t);
  const snapshot = f.profiles.find(1)!;
  f.state.modelMode = 'hold';
  const started = once(f.events, 'model_started');
  const response = await f.prepare();
  await started;
  const text = response.text();
  assert.equal((await f.request('/book', { bookId: 88 })).status, 200);
  assert.equal(frames(await text).at(-1)?.code, 409);
  assert.throws(() => f.profiles.saveWordAi(1, snapshot, 4, content()), /已变化/);
  assert.equal(f.profiles.find(1)?.bookId, 88);
  assert.equal(f.database.prepare('SELECT count(*) AS n FROM user_agent_word_learning WHERE book_id = 88').get()?.n, 0);
});

test('timeout sends heartbeats and cancellation closes the model without saving AI', async (t) => {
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

test('only confirmed authentication errors are returned as 401', async (t) => {
  const f = await fixture(t);
  for (const [code, status] of [
    [401, 401],
    [403, 403],
    [500, 502],
  ]) {
    f.state.authCode = code!;
    assert.equal((await f.prepare()).status, status);
  }

  assert.equal(f.state.modelRequests.length, 0);
});

test('repairs invalid v2 caches before readiness and preserves valid AI when only details change', async (t) => {
  const f = await fixture(t);
  f.state.partialIds.add(1);
  await (await f.prepare()).text();
  f.database.prepare('UPDATE user_agent_word_learning SET last_ai_content = ? WHERE topic_id = 2').run('{invalid');
  assert.equal(frames(await (await f.prepare()).text()).at(-1)?.failed, 1);
  assert.deepEqual(
    f.state.modelRequests.at(-1)?.words.map((word) => word.topicId),
    [2, 1],
  );
  assert.equal(f.state.detailCalls.length, 4);
  const details = f.profiles.findWord(1, 77, 3).details as Record<string, unknown>;
  f.database
    .prepare('UPDATE user_agent_word_learning SET word_details = ? WHERE topic_id = 3')
    .run(JSON.stringify({ ...details, version: 1 }));
  await (await f.prepare()).text();
  assert.deepEqual(
    f.state.modelRequests.at(-1)?.words.map((word) => word.topicId),
    [1],
  );
  assert.equal(f.state.detailCalls.length, 5);
  f.state.partialIds.clear();
  assert.equal(frames(await (await f.prepare()).text()).at(-1)?.complete, true);
});

test('per-word database failures preserve successful AI results and can be retried independently', async (t) => {
  const f = await fixture(t);
  f.database.exec(`CREATE TRIGGER fail_one_ai BEFORE UPDATE OF last_ai_content ON user_agent_word_learning
    WHEN NEW.topic_id = 2 AND NEW.last_ai_content IS NOT NULL BEGIN SELECT RAISE(FAIL, 'fixture failure'); END;`);
  const result = frames(await (await f.prepare()).text());
  assert.equal(result.at(-1)?.succeeded, 3);
  assert.equal(result.at(-1)?.failed, 1);
  f.database.exec('DROP TRIGGER fail_one_ai');
  assert.equal(frames(await (await f.prepare()).text()).at(-1)?.complete, true);
  assert.deepEqual(
    f.state.modelRequests.at(-1)?.words.map((word) => word.topicId),
    [2],
  );
});

test('same-book route and plan edits apply to the next batch', async (t) => {
  const f = await fixture(t);
  const snapshot = f.profiles.find(1)!;
  const session = f.profiles.sessions.start(1, snapshot);
  f.profiles.savePlan(1, 3, 5);
  f.profiles.saveLearningRoute(1, 77, 1, '重新排序', [1, 2, 3, 4]);
  assert.doesNotThrow(() => f.profiles.assertPreparationCurrent(1, snapshot));
  assert.deepEqual(f.profiles.sessions.start(1, f.profiles.find(1)!)?.topicIds, session?.topicIds);
});

test('resolves roadmap options under the shared ceiling, retries only missing options and never learns distractors', async (t) => {
  const f = await fixture(t);
  f.state.roadmapOptions[4] = [91, 91, 4, 92];
  f.state.failDetails.add(92);
  const first = frames(await (await f.prepare()).text());
  assert.equal(first.at(-1)?.failed, 1);
  assert.ok(f.state.maxDetails <= 3);
  assert.equal(f.state.detailCalls.filter((id) => id === 91).length, 1);
  f.state.failDetails.clear();
  f.state.absentOptions.add(92);
  const result = frames(await (await f.prepare()).text());
  assert.equal(result.at(-1)?.complete, true);
  assert.equal(f.state.detailCalls.filter((id) => id === 91).length, 1);
  assert.equal(f.state.detailCalls.filter((id) => id === 4).length, 1);
  const details = f.profiles.findWord(1, 77, 4).details as { options: { topicId: number }[]; unavailableOptionIds: number[] };
  assert.deepEqual(
    details.options.map((item) => item.topicId),
    [91],
  );
  assert.deepEqual(details.unavailableOptionIds, [92]);
  assert.equal(f.database.prepare('SELECT count(*) AS n FROM user_agent_word_learning WHERE topic_id >= 91').get()?.n, 0);
});
