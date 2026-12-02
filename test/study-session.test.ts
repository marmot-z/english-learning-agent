import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createAgentServer, openRepositories } from '../src/bootstrap.js';
import { createListening, spellingMask } from '../src/modules/study/session.js';
import type { GradeCommand, StudyAction } from '../src/modules/study/session.js';
import { aiContentSchema } from '../src/modules/words/content.js';
import type { PreparedWord } from '../src/modules/words/content.js';
import { createTranslationGrader } from '../src/modules/study/translation-grader.js';

function word(topicId = 11): PreparedWord {
  return {
    topicId,
    details: {
      version: 2,
      topicId,
      topicKey: { topic_id: topicId, word_level_id: 77, tag_id: 1 },
      word: 'annuity',
      accentUs: '/əˈnuːəti/',
      accentUk: '',
      audioUs: 'https://example.test/word.mp3',
      audioUk: '',
      meanings: [{ partOfSpeech: 'n.', chinese: '年金' }],
      phrases: [],
      variants: ['annuities'],
      sentences: [
        {
          english: 'Their annuity is a monthly annuity.',
          chinese: '他们的年金按月支付。',
          audio: 'https://example.test/sentence.mp3',
          image: '',
        },
      ],
      optionTopicIds: [91, 92, 93],
      unavailableOptionIds: [],
      optionsReady: true,
      options: [
        { topicId: 91, word: 'antiquity' },
        { topicId: 92, word: 'apple' },
        { topicId: 93, word: 'ANNUITY' },
      ],
    },
    aiContent: {
      commonMeanings: [{ partOfSpeech: 'n.', chinese: '年金' }],
      collocations: [1, 2].map((id) => ({
        collocationId: `u${id}`,
        phrase: id === 1 ? 'monthly annuity' : 'receive an annuity',
        chinese: '常见用法介绍',
        exampleEn: `They receive an annuity of ${id} dollars.`,
        exampleCn: '他们领取年金。',
      })),
      exercises: [1, 2].map((id) => ({
        collocationId: `u${id}`,
        chinese: `她领取${id}份年金。`,
        referenceEn: `She receives ${id} annuities.`,
        hint: '注意动词与年金的搭配。',
      })),
    },
  };
}

function fixture(t: TestContext, words = [word()], preparedCount = words.length) {
  const directory = mkdtempSync(join(tmpdir(), 'agent-study-'));
  const filename = join(directory, 'study.sqlite');
  let repositories = openRepositories(filename);
  const database = new DatabaseSync(filename);
  repositories.profiles.selectBook(1, 77, '年金');
  repositories.books.save(
    { bookId: 77, name: '词书77', introduction: '年金' },
    { rationale: '路线', topicIds: words.map((item) => item.topicId) },
  );
  const snapshot = repositories.profiles.find(1)!;
  const preparing = repositories.sessions.start(1, snapshot)!;

  for (const item of words) {
    repositories.words.saveWordDetails(1, snapshot, item.details);
    repositories.words.saveWordAi(1, snapshot, item.topicId, item.aiContent);
  }

  let session = repositories.sessions.ready(1, snapshot, preparing.id, words.slice(0, preparedCount));
  const command = (extra: object) => ({
    sessionId: session.id,
    actionId: randomUUID(),
    bookRevision: repositories.profiles.find(1)!.bookRevision,
    expectedRevision: session.revision,
    ...extra,
  });
  const act = (extra: object) => {
    session = repositories.sessions.action(1, command(extra) as StudyAction);

    return session;
  };
  const toTranslation = () => {
    act({ type: 'next' });
    act({ type: 'next' });
    act({ type: 'next' });
    act({ type: 'spell', answer: ' ANNUITY ' });
  };
  const grade = (grades = ['perfect', 'acceptable']) => {
    const input = command({ answers: { u1: 'She gets a pension.', u2: 'She receives two annuities.' } }) as GradeCommand;
    const begin = repositories.sessions.beginGrade(1, input);
    session = repositories.sessions.finishGrade(1, input, begin.session.revision, {
      results: grades.map((grade, index) => ({
        collocationId: `u${index + 1}`,
        grade,
        feedback: '评语',
        suggestedEn: 'Suggested translation.',
      })),
    });

    return input;
  };
  t.after(() => {
    database.close();
    repositories.close();
    rmSync(directory, { recursive: true, force: true });
  });

  return {
    get repositories() {
      return repositories;
    },
    database,
    get session() {
      return session;
    },
    act,
    command,
    toTranslation,
    grade,
    restart() {
      repositories.close();
      repositories = openRepositories(filename);
      session = repositories.sessions.current(1, 77)!;
    },
    sync() {
      session = repositories.sessions.current(1, 77)!;
    },
  };
}

test('collocations navigate in both directions, persist the position and enter spelling only after the last item', (t) => {
  const f = fixture(t);
  assert.throws(() => f.act({ type: 'previous' }), /阶段/);
  f.act({ type: 'next' });
  assert.throws(() => f.act({ type: 'previous' }), /阶段/);
  f.act({ type: 'next' });
  assert.equal(f.session.collocationIndex, 1);
  f.act({ type: 'previous' });
  assert.equal(f.session.collocationIndex, 0);
  assert.equal(f.session.stage, 'collocations');
  f.restart();
  assert.equal(f.session.collocationIndex, 0);
  f.act({ type: 'next' });
  assert.equal(f.session.stage, 'collocations');
  f.act({ type: 'next' });
  assert.equal(f.session.stage, 'spelling');
  assert.throws(() => f.act({ type: 'previous' }), /阶段/);
  assert.deepEqual(
    { ...f.database.prepare('SELECT learning_count, error_count FROM user_agent_word_learning').get() },
    { learning_count: 0, error_count: 0 },
  );
});

test('full word flow counts each wrong answer once and atomically completes without replay increments', (t) => {
  const f = fixture(t);
  assert.throws(() => f.act({ type: 'listen', topicId: 11 }), /阶段/);
  f.act({ type: 'next' });
  f.act({ type: 'next' });
  f.act({ type: 'next' });
  assert.equal(f.session.stage, 'spelling');
  const hint = f.act({ type: 'hint' }).spellingMask;
  const wrong = f.command({ type: 'spell', answer: 'wrong' }) as StudyAction;
  f.repositories.sessions.action(1, wrong);
  f.repositories.sessions.action(1, wrong);
  f.sync();
  assert.equal(f.session.spellingHint, false);
  assert.equal(f.session.spellingMask, hint);
  assert.equal(f.session.spelling, '');
  assert.equal(f.database.prepare('SELECT error_count FROM user_agent_word_learning').get()?.error_count, 1);
  f.act({ type: 'spell', answer: ' ANNUITY ' });
  assert.equal(f.session.stage, 'translation');
  assert.throws(() => f.repositories.sessions.beginGrade(1, f.command({ answers: { u1: 'Only one' } }) as GradeCommand), /全部/);
  const grade = f.grade(['pattern_only', 'incorrect']);
  assert.equal(f.session.stage, 'feedback');
  assert.equal(f.repositories.sessions.beginGrade(1, grade).replay, true);
  assert.equal(f.database.prepare('SELECT error_count FROM user_agent_word_learning').get()?.error_count, 3);
  f.act({ type: 'next' });
  const order = f.session.listening?.options;
  f.act({ type: 'listen', topicId: 91 });
  assert.deepEqual(f.session.listening?.options, order);
  assert.equal(f.repositories.words.learnedCount(1, 77), 0);
  const correct = f.command({ type: 'listen', topicId: 11 }) as StudyAction;
  const completed = f.repositories.sessions.action(1, correct);
  assert.equal(completed.status, 'completed');
  f.repositories.sessions.action(1, correct);
  assert.equal(f.repositories.words.learnedCount(1, 77), 1);
  assert.deepEqual(
    { ...f.database.prepare('SELECT learning_count, error_count FROM user_agent_word_learning').get() },
    { learning_count: 1, error_count: 4 },
  );
});

test('draft editing invalidates feedback, hints persist, and all grade categories allow continuation', (t) => {
  const f = fixture(t);
  f.toTranslation();
  f.grade();
  f.act({ type: 'hint', collocationId: 'u1' });
  f.act({ type: 'save_draft', spelling: '', translations: { u1: 'A new answer.', u2: 'Another answer.' } });
  assert.equal(f.session.stage, 'translation');
  assert.deepEqual(f.session.grades, []);
  assert.deepEqual(f.session.translationHints, ['u1']);
  assert.throws(() => f.act({ type: 'next' }), /阶段/);
  f.grade(['perfect', 'acceptable']);
  assert.equal(f.database.prepare('SELECT error_count FROM user_agent_word_learning').get()?.error_count, 0);
  f.act({ type: 'next' });
  assert.equal(f.session.stage, 'listening');
});

test('resource skips remain explicit and do not count as errors', (t) => {
  const item = word();
  item.details.audioUs = '';
  item.details.sentences = [];
  const f = fixture(t, [item]);
  f.act({ type: 'next' });
  f.act({ type: 'next' });
  f.act({ type: 'next' });
  f.act({ type: 'skip', reason: 'missing_resource' });
  f.grade();
  f.act({ type: 'next' });
  f.act({ type: 'skip', reason: 'missing_resource' });
  assert.equal(f.session.status, 'completed');
  assert.equal(f.session.skips.length, 2);
  assert.equal(f.database.prepare('SELECT error_count FROM user_agent_word_learning').get()?.error_count, 0);
});

test('restores per-book progress, isolates accounts, rejects stale tabs and retains immutable content', (t) => {
  const f = fixture(t, [word(), word(12)]);
  f.act({ type: 'next' });
  const old = f.command({ type: 'next' }) as StudyAction;
  f.act({ type: 'next' });
  assert.throws(() => f.repositories.sessions.action(1, old), /其他页面/);
  assert.throws(() => f.repositories.sessions.action(2, old), /不存在/);
  f.repositories.profiles.savePlan(1, 0, 0);
  f.repositories.profiles.selectBook(1, 88, '其他词书');
  assert.throws(() => f.repositories.sessions.action(1, old), /词书/);
  f.repositories.profiles.selectBook(1, 77, '原词书');
  assert.deepEqual(f.repositories.profiles.find(1)?.wordOrder, [11, 12]);
  assert.equal(f.repositories.sessions.start(1, f.repositories.profiles.find(1)!)?.id, f.session.id);
  const snapshot = f.repositories.profiles.find(1)!;
  const replacement = word();
  replacement.aiContent.commonMeanings[0]!.chinese = '缓存变化';
  f.repositories.words.saveWordAi(1, snapshot, 11, replacement.aiContent);
  f.restart();
  assert.equal(f.session.collocationIndex, 1);
  assert.equal(f.session.words[0]?.aiContent.commonMeanings[0]?.chinese, '年金');
});

test('restart and cancelled or malformed grading preserve drafts and never add errors', (t) => {
  const f = fixture(t);
  f.toTranslation();
  const input = f.command({ answers: { u1: 'One answer.', u2: 'Second answer.' } }) as GradeCommand;
  const begun = f.repositories.sessions.beginGrade(1, input);
  assert.throws(() => f.repositories.sessions.finishGrade(1, input, begun.session.revision, { results: [] }), /格式/);
  f.restart();
  assert.equal(f.session.grading, false);
  assert.equal(f.session.translations.u1, 'One answer.');
  assert.throws(() => f.repositories.sessions.beginGrade(1, input), /中断/);
  f.grade(['incorrect', 'acceptable']);
  assert.equal(f.database.prepare('SELECT error_count FROM user_agent_word_learning').get()?.error_count, 1);
});

test('database failure rolls back answer state and counters together', (t) => {
  const f = fixture(t);
  f.act({ type: 'next' });
  f.act({ type: 'next' });
  f.act({ type: 'next' });
  const revision = f.session.revision;
  f.database.exec(
    "CREATE TRIGGER fail_errors BEFORE UPDATE OF error_count ON user_agent_word_learning BEGIN SELECT RAISE(FAIL, 'write failure'); END;",
  );
  const command = f.command({ type: 'spell', answer: 'wrong' }) as StudyAction;
  assert.throws(() => f.repositories.sessions.action(1, command), /write failure/);
  assert.equal(f.repositories.sessions.current(1, 77)?.revision, revision);
  f.database.exec('DROP TRIGGER fail_errors');
  f.repositories.sessions.action(1, command);
  assert.equal(f.database.prepare('SELECT error_count FROM user_agent_word_learning').get()?.error_count, 1);
});

test('cloze masks all exact occurrences, supports explicit inflections, and does not match substrings', () => {
  const item = word();
  assert.equal(createListening(item)?.sentence, 'Their ____ is a monthly ____.');
  assert.equal(createListening(item)?.options.length, 3);
  item.details.sentences[0]!.english = 'ANNUITIES help.';
  assert.equal(createListening(item)?.options.find((entry) => entry.topicId === 11)?.word, 'ANNUITIES');
  item.details.sentences[0]!.english = 'annuityish';
  assert.equal(createListening(item), null);
  for (const value of ['dangerous', 'a', 'ice-cream', 'give up']) {
    const mask = spellingMask(value);
    assert.notEqual(mask, value);
    assert.equal(mask.length, value.length);
    assert.equal(mask.replace(/[a-z_]/gi, ''), value.replace(/[a-z]/gi, ''));
  }
});

test('AI v2 validates one-to-one exercises, selected meanings and distinct examples', () => {
  const ai = word().aiContent;
  assert.equal(aiContentSchema.safeParse(ai).success, true);
  for (const invalid of [
    { ...ai, commonMeanings: [] },
    { ...ai, exercises: ai.exercises.slice(0, 1) },
    { ...ai, exercises: ai.exercises.map((item) => ({ ...item, collocationId: 'u1' })) },
    { ...ai, exercises: ai.exercises.map((item, index) => ({ ...item, referenceEn: ai.collocations[index]!.exampleEn })) },
  ])
    assert.equal(aiContentSchema.safeParse(invalid).success, false);
});

async function listen(server: Server): Promise<URL> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  return new URL(`http://127.0.0.1:${address.port}/`);
}

test('HTTP grading sends saved exercises and all answers once, streams feedback and supports >4KiB submissions', async (t) => {
  const f = fixture(t);
  f.toTranslation();
  const inputs: Record<string, unknown>[] = [];
  const helper = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.end(
      JSON.stringify({
        code: request.headers.access_token === 'test' ? 200 : 401,
        data: request.url === '/userInfoWithVip' ? { user: { id: 1 } } : { books_info: [] },
      }),
    );
  });
  const model = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const part of request) chunks.push(Buffer.from(part));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    inputs.push(JSON.parse(body.messages[1].content));
    assert.match(body.messages[0].content, /同义表达/);
    assert.match(body.messages[0].content, /不要求使用目标词/);
    assert.match(body.messages[0].content, /errorSpans/);
    assert.match(body.messages[0].content, /UTF-16/);
    const results = ['perfect', 'acceptable'].map((grade, index) => ({
      collocationId: `u${index + 1}`,
      grade,
      feedback: '自然的同义表达。',
      suggestedEn: 'She gets a pension.',
    }));
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end(
      `data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify({ results }) }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
    );
  });
  const helperUrl = await listen(helper);
  const modelUrl = await listen(model);
  const agent = createAgentServer(helperUrl, f.repositories, {
    translationGrader: createTranslationGrader({ baseURL: modelUrl.href, apiKey: 'fixture', model: 'fixture' }),
  });
  const url = await listen(agent);
  t.after(async () => {
    for (const server of [agent, helper, model]) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  const command = f.command({ answers: { u1: 'A'.repeat(2000), u2: 'B'.repeat(2000) } });
  assert.ok(JSON.stringify(command).length > 4096);
  const request = () =>
    fetch(new URL('api/learning-agent/profile/study-session/grade-translation', url), {
      method: 'POST',
      headers: { access_token: 'test' },
      body: JSON.stringify(command),
    });
  const first = await request();
  assert.equal(first.status, 200);
  const text = await first.text();
  assert.match(text, /event: done/);
  assert.match(text, /perfect/);
  await (await request()).text();
  assert.equal(inputs.length, 1);
  const exercises = inputs[0]?.exercises as Record<string, unknown>[];
  assert.equal(exercises.length, 2);
  assert.equal(exercises[0]?.referenceEn, word().aiContent.exercises[0]?.referenceEn);
  assert.equal(exercises[0]?.hint, word().aiContent.exercises[0]?.hint);
  assert.equal(f.database.prepare('SELECT error_count FROM user_agent_word_learning').get()?.error_count, 0);
});

test('HTTP timeout restores pending grading and rejects oversized and unauthenticated submissions', async (t) => {
  const f = fixture(t);
  f.toTranslation();
  const helper = createServer((_request, response) => response.end(JSON.stringify({ code: 200, data: { user: { id: 1 } } })));
  const helperUrl = await listen(helper);
  const agent = createAgentServer(helperUrl, f.repositories, {
    translationGrader: async (_word, _answers, signal) =>
      new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
    gradingTimeoutMs: 60,
    heartbeatMs: 10,
  });
  const url = await listen(agent);
  t.after(async () => {
    for (const server of [agent, helper]) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  const request = (body: string, token = 'test') =>
    fetch(new URL('api/learning-agent/profile/study-session/grade-translation', url), {
      method: 'POST',
      headers: token ? { access_token: token } : {},
      body,
    });
  assert.equal((await request('{}', '')).status, 401);
  assert.equal((await request(' '.repeat(32769))).status, 413);
  const command = f.command({ answers: { u1: 'Answer one.', u2: 'Answer two.' } });
  const text = await (await request(JSON.stringify(command))).text();
  assert.match(text, /heartbeat/);
  assert.match(text, /504/);
  assert.equal(f.repositories.sessions.current(1, 77)?.grading, false);
  assert.equal(f.database.prepare('SELECT error_count FROM user_agent_word_learning').get()?.error_count, 0);
  f.sync();
  const abort = new AbortController();
  const cancelled = await fetch(new URL('api/learning-agent/profile/study-session/grade-translation', url), {
    method: 'POST',
    headers: { access_token: 'test' },
    signal: abort.signal,
    body: JSON.stringify(f.command({ answers: { u1: 'Retained answer.', u2: 'Second retained answer.' } })),
  });
  const reading = cancelled.text();
  abort.abort();
  await assert.rejects(reading);

  for (let attempt = 0; attempt < 20 && f.repositories.sessions.current(1, 77)?.grading; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  assert.equal(f.repositories.sessions.current(1, 77)?.grading, false);
  assert.equal(f.repositories.sessions.current(1, 77)?.translations.u1, 'Retained answer.');
  assert.equal(f.database.prepare('SELECT error_count FROM user_agent_word_learning').get()?.error_count, 0);
});

test('hinted spelling requires a new independent answer and wrong answers reset the hint input', (t) => {
  const f = fixture(t);
  f.act({ type: 'next' });
  f.act({ type: 'next' });
  f.act({ type: 'next' });
  f.act({ type: 'hint' });
  assert.equal(f.session.spelling, f.session.spellingMask);
  f.act({ type: 'spell', answer: 'annuity' });
  assert.equal(f.session.stage, 'spelling');
  assert.equal(f.session.spellingHint, false);
  assert.equal(f.session.spelling, '');
  assert.equal(f.session.lastAnswer, 'correct');
  assert.equal(f.database.prepare('SELECT error_count FROM user_agent_word_learning').get()?.error_count, 0);
  f.act({ type: 'hint' });
  f.act({ type: 'spell', answer: 'wrong' });
  assert.equal(f.session.stage, 'spelling');
  assert.equal(f.session.spellingHint, false);
  assert.equal(f.session.spelling, '');
  assert.equal(f.database.prepare('SELECT error_count FROM user_agent_word_learning').get()?.error_count, 1);
  f.act({ type: 'spell', answer: 'annuity' });
  assert.equal(f.session.stage, 'translation');
});


test('next-word resources merge without invalidating an in-flight translation grade', (t) => {
  const f = fixture(t, [word(), word(12)], 1);
  f.toTranslation();
  const command = f.command({ answers: { u1: 'She gets a pension.', u2: 'She receives two annuities.' } }) as GradeCommand;
  const begin = f.repositories.sessions.beginGrade(1, command);
  const merged = f.repositories.sessions.savePreparedWord(1, f.repositories.profiles.find(1)!, f.session.id, word(12));
  assert.equal(merged.revision, begin.session.revision);
  assert.equal(merged.grading, true);
  assert.deepEqual(merged.translations, command.answers);
  const finished = f.repositories.sessions.finishGrade(1, command, begin.session.revision, {
    results: [1, 2].map((index) => ({ collocationId: `u${index}`, grade: 'perfect', feedback: '正确', suggestedEn: 'A correct sentence.' })),
  });
  assert.equal(finished.stage, 'feedback');
  assert.deepEqual(finished.words.map((item) => item.topicId), [11, 12]);
});

test('next-word resources preserve saved drafts, masks, hints and the current action revision', (t) => {
  const f = fixture(t, [word(), word(12)], 1);
  f.act({ type: 'next' });
  f.act({ type: 'next' });
  f.act({ type: 'next' });
  f.act({ type: 'hint' });
  f.act({ type: 'save_draft', spelling: 'my draft', translations: {} });
  const before = f.session;
  const merged = f.repositories.sessions.savePreparedWord(1, f.repositories.profiles.find(1)!, before.id, word(12));
  assert.deepEqual({ ...merged, words: [] }, { ...before, words: [] });
  f.act({ type: 'spell', answer: 'annuity' });
  assert.equal(f.session.stage, 'spelling');
  assert.equal(f.session.words.length, 2);
});

test('replaying a waiting transition remains valid after the current resources arrive', (t) => {
  const f = fixture(t, [word(), word(12)], 1);
  f.toTranslation();
  f.grade();
  f.act({ type: 'next' });
  const command = f.command({ type: 'listen', topicId: 11 }) as StudyAction;
  const waiting = f.repositories.sessions.action(1, command);
  assert.equal(waiting.status, 'preparing');
  assert.equal(waiting.currentIndex, 1);
  const resumed = f.repositories.sessions.savePreparedWord(1, f.repositories.profiles.find(1)!, waiting.id, word(12));
  assert.equal(resumed.status, 'learning');
  assert.equal(resumed.revision, waiting.revision + 1);
  const replay = f.repositories.sessions.action(1, command);
  assert.equal(replay.status, 'preparing');
  assert.equal(replay.words.length, replay.currentIndex);
  assert.equal(f.repositories.sessions.current(1, 77)?.status, 'learning');
  assert.equal(f.repositories.words.learnedCount(1, 77), 1);
});
