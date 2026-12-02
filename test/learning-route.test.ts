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
import { createAgentServer, openRepositories } from '../src/bootstrap.js';
import { createRoutePlanner } from '../src/modules/learning-route/planner.js';
import type { RoutePlanner } from '../src/modules/learning-route/types.js';

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  return new URL(`http://127.0.0.1:${address.port}/`);
}

async function fixture(t: TestContext, count = 6, options: { planner?: RoutePlanner; timeout?: number; legacyLimit?: boolean; key?: string } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'agent-route-'));
  const filename = join(directory, 'profile.sqlite');
  const repositories = openRepositories(filename);
  const database = new DatabaseSync(filename);
  const signal = new EventEmitter();
  const keys = Array.from({ length: count }, (_, index) => ({
    topic_id: index + 10001,
    word_level_id: 77,
    tag_id: index % 7,
  }));
  const state = {
    modelCalls: 0,
    helperRequests: [] as string[],
    emptyRoadmap: false,
    requests: [] as any[],
    mode: 'success',
    missing: new Set<number>(),
    firstMissing: new Set<number>(),
    metadataCalls: 0,
    activeMetadata: 0,
    maxMetadata: 0,
    badKey: false,
  };
  const seen = new Set<number>();
  const book = (id: number) => ({
    id,
    name: `词书${id}`,
    desc: '常用词入门，循序渐进。',
    total_words_count: count,
  });
  const helper = createServer(async (request, response) => {
    state.helperRequests.push(request.url ?? '');
    const token = request.headers.access_token;
    response.setHeader('Content-Type', 'application/json');

    if (token !== 'user-a' && token !== 'user-b') {
      response.end(JSON.stringify({ code: 401 }));

      return;
    }

    let data: unknown;

    if (request.url === '/userInfoWithVip') {
      data = { user: { id: token === 'user-a' ? 1 : 2 } };
    } else if (request.url === '/booksInfo') {
      data = { books_info: [book(77), book(88)] };
    } else if (request.url?.startsWith('/roadmap?bookId=')) {
      data = state.emptyRoadmap ? [] : [...keys, keys[0]];
    } else if (request.url === '/wordListWordMetaV2' && request.method === 'POST') {
      const chunks: Buffer[] = [];

      for await (const chunk of request) {
        chunks.push(Buffer.from(chunk));
      }

      const batch = JSON.parse(Buffer.concat(chunks).toString());
      assert.ok(batch.length <= 200);
      state.metadataCalls++;
      state.activeMetadata++;
      state.maxMetadata = Math.max(state.activeMetadata, state.maxMetadata);
      await delay(2);
      data = batch
        .flatMap((key: (typeof keys)[number]) => {
          assert.deepEqual(key, keys[key.topic_id - 10001]);
          const wasSeen = seen.has(key.topic_id);
          seen.add(key.topic_id);

          if (state.missing.has(key.topic_id) || (state.firstMissing.has(key.topic_id) && !wasSeen)) {
            return [];
          }

          return [
            {
              topic_key: { ...key, tag_id: state.badKey ? 999 : key.tag_id },
              word: `word${key.topic_id}`,
              mean_cn: key.topic_id % 2 ? '常用含义' : null,
            },
          ];
        })
        .reverse();
      state.activeMetadata--;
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
    state.modelCalls++;
    state.requests.push(body);
    response.on('close', () => signal.emit('model_closed'));
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk = (content: string, finish_reason: string | null = null) => {
      response.write(
        `data: ${JSON.stringify({
          id: 'test',
          object: 'chat.completion.chunk',
          choices: [
            {
              index: 0,
              delta: { content },
              finish_reason,
            },
          ],
        })}\n\n`,
      );
    };
    signal.emit('model_started');

    if (state.mode === 'error') {
      response.destroy();

      return;
    }

    if (state.mode === 'hold') {
      chunk('{"rationale":"正在规划');

      return;
    }

    const input = JSON.parse(body.messages[1].content);
    const ids = input.words.map((word: { topicId: number }) => word.topicId).reverse();
    let result: unknown;

    if ('bookName' in input) {
      result = {
        rationale: state.mode === 'empty' ? '' : state.mode === 'long_summary' ? '😀'.repeat(110) : '先学核心表达，再按场景展开，由简到难。',
        categories: state.mode === 'bad_outline' ? [] : [
          { name: '核心', description: '基础表达', orderingRule: '由简到难' },
          { name: '场景', description: '日常场景', orderingRule: '实用优先' },
        ],
      };
    } else if ('category' in input) {
      const half = Math.ceil(ids.length / 2);
      let selected = input.category.name === '核心' ? ids.slice(0, half) : ids.slice(half);

      if (['missing', 'repair_missing', 'repair_duplicate', 'repair_extra', 'overlap'].includes(state.mode)) {
        selected = selected.filter((id: number) => id > 10002);
      }

      if (state.mode === 'overlap' && input.category.name === '场景') {
        selected.unshift(ids[0]);
      }

      if (state.mode === 'extra') selected.push(999999);
      if (state.mode === 'invalid_id') selected.push('10001');
      result = { topicIds: selected };
    } else {
      if (state.mode === 'repair_missing') ids.pop();
      if (state.mode === 'repair_duplicate') ids[0] = ids[1];
      if (state.mode === 'repair_extra') ids.push(10006);
      result = { topicIds: ids };
    }

    let content = JSON.stringify(result);

    if (state.mode === 'json') {
      content = content.slice(0, -1);
    }

    for (let offset = 0; offset < content.length; offset += 17) {
      chunk(content.slice(offset, offset + 17));
    }

    chunk('', state.mode === 'length' ? 'length' : 'stop');
    response.end('data: [DONE]\n\n');
  });
  const modelUrl = await listen(model);
  const planner =
    options.planner ??
    createRoutePlanner({
      baseURL: new URL('v1/', modelUrl).href,
      apiKey: 'test-key',
      model: 'test-model',
      ...(options.legacyLimit ? { tokenLimitField: 'max_tokens', maxOutputTokens: 40000 } : {}),
    });
  const agent = createAgentServer(helperUrl, repositories, {
    routePlanner: planner,
    routeTimeoutMs: options.timeout,
    internalApiKey: options.key ?? 'internal-test-key',
  });
  const agentUrl = await listen(agent);
  t.after(async () => {
    for (const server of [agent, helper, model]) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    database.close();
    repositories.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const select = async (id = 77, token = 'user-a') => {
    const response = await fetch(new URL('api/learning-agent/profile/book', agentUrl), {
      method: 'PUT',
      headers: { access_token: token },
      body: JSON.stringify({ bookId: id }),
    });
    assert.equal(response.status, 200);

    return (await response.json()).data;
  };
  const generate = (bookId = 77, input: { token?: string; key?: string; signal?: AbortSignal } = {}) =>
    fetch(new URL(`api/learning-agent/internal/books/${bookId}/learning-route`, agentUrl), {
      method: 'POST',
      headers: { access_token: input.token ?? 'user-a', 'x-learning-agent-key': input.key ?? 'internal-test-key' },
      signal: input.signal,
    });

  return { repositories, database, keys, state, signal, select, generate, agentUrl };
}

test('4000 words load metadata serially and run outline then ordered categories with full means', async (t) => {
  const f = await fixture(t, 4000);
  f.state.firstMissing.add(10001);
  const response = await f.generate();
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /application\/json/);
  const { data } = await response.json();
  const expected = f.keys.map((key) => key.topic_id).reverse();
  assert.deepEqual(data.topicIds, expected);
  assert.deepEqual(Object.keys(data).sort(), ['rationale', 'topicIds']);
  assert.deepEqual(f.repositories.books.find(77)?.topicIds, expected);
  assert.equal(f.repositories.profiles.find(1), null);
  assert.equal(f.state.modelCalls, 3);
  assert.equal(f.state.metadataCalls, 21);
  assert.equal(f.state.maxMetadata, 1);

  for (const request of f.state.requests) {
    assert.equal(request.stream, true);
    assert.deepEqual(request.response_format, { type: 'json_object' });
    assert.equal(request.max_completion_tokens, 32768);
  }

  const prompts = f.state.requests.map((request) => JSON.parse(request.messages[1].content));
  assert.equal(prompts[0].bookName, '词书77');
  assert.match(prompts[0].bookIntroduction, /常用词入门/);
  assert.equal(prompts[0].words.length, 4000);
  assert.deepEqual(Object.keys(prompts[0].words[0]), ['topicId', 'word', 'means']);
  assert.equal(prompts[0].words[1].means, '');
  assert.equal(prompts[1].category.name, '核心');
  assert.equal(prompts[2].category.name, '场景');
  assert.deepEqual(prompts[1].words, prompts[0].words);
  assert.deepEqual(prompts[2].words, prompts[0].words);
  assert.deepEqual(prompts[1].assignedTopicIds, []);
  assert.deepEqual(prompts[2].assignedTopicIds, expected.slice(0, 2000));
});

test('deduplicates overlapping categories and repairs the actual missing set once at the end', async (t) => {
  const f = await fixture(t);
  f.state.mode = 'overlap';
  const response = await f.generate();
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).data.topicIds, [10006, 10005, 10004, 10003, 10002, 10001]);
  assert.equal(f.state.modelCalls, 4);
  const repair = JSON.parse(f.state.requests[3].messages[1].content);
  assert.deepEqual(repair.words.map((word: { topicId: number }) => word.topicId), [10001, 10002]);
  assert.deepEqual(Object.keys(repair), ['words']);
});

test('malformed outline, invalid category IDs and unsuccessful repairs preserve every old field', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.generate()).status, 200);
  const original = f.repositories.books.find(77);

  for (const mode of ['empty', 'bad_outline', 'extra', 'invalid_id', 'repair_missing', 'repair_duplicate', 'repair_extra', 'json', 'length', 'error']) {
    f.state.mode = mode;
    const before = f.state.modelCalls;
    const response = await f.generate();
    assert.equal(response.status, 502, mode);
    assert.deepEqual(f.repositories.books.find(77), original, mode);
    assert.equal(f.state.modelCalls - before, mode.startsWith('repair_') ? 4 : ['extra', 'invalid_id'].includes(mode) ? 2 : 1);
  }

  f.state.mode = 'success';
  assert.equal((await f.generate()).status, 200);
});

test('repeated requests always regenerate and retain created_at while replacing validated data', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.generate()).status, 200);
  f.database.prepare("UPDATE agent_book SET created_at = 'original', updated_at = 'previous' WHERE book_id = 77").run();
  const calls = f.state.modelCalls;
  f.state.mode = 'long_summary';
  const response = await f.generate();
  assert.equal(response.status, 200);
  const { data } = await response.json();
  const saved = f.repositories.books.find(77);
  assert.equal(f.state.modelCalls, calls + 3);
  assert.equal(saved?.createdAt, 'original');
  assert.notEqual(saved?.updatedAt, 'previous');
  assert.equal(saved?.rationale, data.rationale);
  assert.equal([...data.rationale].length, 100);
  assert.ok(data.rationale.endsWith('…'));
});

test('shared profiles use book data across accounts and switches without changing users or revisions', async (t) => {
  const f = await fixture(t);
  await f.select();
  await f.select(77, 'user-b');
  const before = f.database.prepare('SELECT * FROM user_agent_profile ORDER BY user_id').all();
  assert.equal((await f.generate()).status, 200);
  assert.deepEqual(f.database.prepare('SELECT * FROM user_agent_profile ORDER BY user_id').all(), before);
  const first = f.repositories.profiles.find(1);
  const second = f.repositories.profiles.find(2);
  assert.deepEqual(first?.wordOrder, second?.wordOrder);
  assert.equal(first?.bookIntroduction, '常用词入门，循序渐进。');
  assert.equal(first?.learningRoute, f.repositories.books.find(77)?.rationale);
  await f.select(88);
  assert.equal(f.repositories.profiles.find(1)?.wordOrder, null);
  await f.select();
  assert.deepEqual(f.repositories.profiles.find(1)?.wordOrder, first?.wordOrder);
  const response = await fetch(new URL('api/learning-agent/profile', f.agentUrl), { headers: { access_token: 'user-b' } });
  assert.deepEqual((await response.json()).data.wordOrder, first?.wordOrder);
});

test('key, token and book validation reject requests before expensive operations; old endpoint is gone', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.generate(77, { key: '' })).status, 403);
  assert.equal((await f.generate(77, { key: 'incorrect' })).status, 403);
  assert.equal(f.state.helperRequests.length, 0);
  assert.equal((await f.generate(77, { token: '' })).status, 401);
  assert.equal((await f.generate(77, { token: 'expired' })).status, 401);
  assert.equal((await f.generate(0)).status, 400);
  assert.equal((await f.generate(-1)).status, 400);
  assert.equal((await f.generate(1.5)).status, 400);
  assert.equal((await f.generate(Number.MAX_SAFE_INTEGER + 1)).status, 400);
  assert.equal((await f.generate(999)).status, 404);
  const old = await fetch(new URL('api/learning-agent/profile/learning-route', f.agentUrl), { method: 'POST' });
  assert.equal(old.status, 404);
  assert.equal(f.state.modelCalls, 0);
  assert.equal(f.state.metadataCalls, 0);
  const disabled = await fixture(t, 3, { key: '' });
  assert.equal((await disabled.generate()).status, 503);
  assert.equal(disabled.state.helperRequests.length, 0);
});

test('missing, mismatched or empty word data fails before AI, and retry works', async (t) => {
  const f = await fixture(t);
  f.state.missing.add(10001);
  assert.equal((await f.generate()).status, 502);
  assert.equal(f.state.metadataCalls, 2);
  f.state.missing.clear();
  f.state.badKey = true;
  assert.equal((await f.generate()).status, 502);
  f.state.badKey = false;
  f.state.emptyRoadmap = true;
  assert.equal((await f.generate()).status, 502);
  assert.equal(f.state.modelCalls, 0);
  assert.equal(f.repositories.books.find(77), null);
  f.state.emptyRoadmap = false;
  assert.equal((await f.generate()).status, 200);
});

test('same-book concurrency is blocked across users; switching books does not cancel planning', async (t) => {
  let release = () => {};
  let notify = () => {};
  const started = new Promise<void>((resolve) => { notify = resolve; });
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  const f = await fixture(t, 3, { planner: async ({ bookName, words }) => {
    if (bookName === '词书77') {
      notify();
      await waiting;
    }

    return { rationale: '路线', topicIds: words.map((word) => word.topicId) };
  } });
  t.after(release);
  const pending = f.generate();
  await started;
  assert.equal((await f.generate(77, { token: 'user-b' })).status, 409);
  assert.equal((await f.generate(88)).status, 200);
  await f.select(88);
  release();
  assert.equal((await pending).status, 200);
  assert.equal(f.repositories.books.find(77)?.topicIds.length, 3);
  assert.equal(f.repositories.profiles.find(1)?.bookId, 88);
});

test('disconnect aborts the model without replacing old data and releases the book lock', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.generate()).status, 200);
  const original = f.repositories.books.find(77);
  f.state.mode = 'hold';
  const controller = new AbortController();
  const started = once(f.signal, 'model_started');
  const pending = f.generate(77, { signal: controller.signal });
  const rejected = assert.rejects(pending);
  await started;
  const closed = once(f.signal, 'model_closed');
  controller.abort();
  await rejected;
  await closed;
  assert.deepEqual(f.repositories.books.find(77), original);
  f.state.mode = 'success';
  assert.equal((await f.generate()).status, 200);
});

test('timeout returns JSON 504, cancels the model and leaves no book record', async (t) => {
  const f = await fixture(t, 3, { timeout: 150 });
  f.state.mode = 'hold';
  const response = await f.generate();
  assert.equal(response.status, 504);
  assert.equal((await response.json()).code, 504);
  assert.equal(f.repositories.books.find(77), null);
  f.state.mode = 'success';
  assert.equal((await f.generate()).status, 200);
});

test('a database error cannot partially replace an existing book', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.generate()).status, 200);
  const original = f.repositories.books.find(77);
  f.database.exec("CREATE TRIGGER reject_route BEFORE UPDATE ON agent_book BEGIN SELECT RAISE(FAIL, 'test failure'); END");
  f.state.mode = 'long_summary';
  assert.equal((await f.generate()).status, 500);
  assert.deepEqual(f.repositories.books.find(77), original);
});

test('supports legacy model output limits for every stage and fails clearly without configuration', async (t) => {
  const f = await fixture(t, 3, { legacyLimit: true });
  assert.equal((await f.generate()).status, 200);
  assert.equal(f.state.modelCalls, 3);

  for (const request of f.state.requests) {
    assert.equal(request.max_tokens, 40000);
    assert.equal(request.max_completion_tokens, undefined);
  }

  const missing = await fixture(t, 3, { planner: createRoutePlanner({}) });
  const response = await missing.generate();
  assert.equal(response.status, 503);
  assert.match((await response.json()).message, /OPENAI_MODEL/);
  assert.equal(missing.repositories.books.find(77), null);
});

test('legacy database gains shared storage, ignores personal routes and retains old columns and progress', () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-legacy-'));
  const filename = join(directory, 'profile.sqlite');
  const database = new DatabaseSync(filename);
  database.exec(`CREATE TABLE user_agent_profile (
    user_id INTEGER PRIMARY KEY, book_id INTEGER NOT NULL, book_introduction TEXT,
    learning_route TEXT, word_order TEXT, created_at TEXT, updated_at TEXT
  );
    INSERT INTO user_agent_profile VALUES (1, 77, '原简介', '私人旧路线', '[3,2,1]', 'original', 'original');`);
  database.close();
  const repositories = openRepositories(filename);
  const inspecting = new DatabaseSync(filename);

  try {
    assert.deepEqual(repositories.profiles.find(1), {
      bookId: 77, bookIntroduction: '原简介', learningRoute: null, wordOrder: null,
      bookRevision: 1, dailyNew: 10, dailyReview: 5,
    });
    repositories.books.save({ bookId: 77, name: '书名', introduction: '共享简介' }, { rationale: '共享路线', topicIds: [2, 1, 3] });
    assert.deepEqual(repositories.profiles.find(1)?.wordOrder, [2, 1, 3]);
    assert.equal(repositories.profiles.find(1)?.bookIntroduction, '共享简介');
    repositories.profiles.selectBook(1, 88, '其他词书');
    const row = inspecting.prepare('SELECT learning_route, word_order, created_at FROM user_agent_profile').get();
    assert.equal(row?.learning_route, '私人旧路线');
    assert.equal(row?.word_order, '[3,2,1]');
    assert.equal(row?.created_at, 'original');
  } finally {
    inspecting.close();
    repositories.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
