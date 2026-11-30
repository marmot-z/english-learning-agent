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
import { openProfileRepository } from '../src/profile-repository.js';
import { createAgentServer } from '../src/agent-server.js';
import type { GradeCommand, StudyAction } from '../src/study-session.js';
import type { PreparedWord } from '../src/word-content.js';
import { buildStudySummary, createStudySummaryGenerator, validateTeachingContent } from '../src/study-summary.js';
import type { StudySummary, StudySummaryGenerator, TeachingContent } from '../src/study-summary.js';

function preparedWord(topicId: number, audio = true): PreparedWord {
  return {
    topicId,
    details: {
      version: 2, topicId, topicKey: { topic_id: topicId, word_level_id: 77, tag_id: 1 }, word: 'avoid', accentUs: '', accentUk: '',
      audioUs: audio ? 'https://example.test/avoid.mp3' : '', audioUk: '', meanings: [{ partOfSpeech: 'v.', chinese: '避免' }],
      phrases: [], variants: ['avoids'],
      sentences: audio ? [{ english: 'She avoids coffee.', chinese: '她不喝咖啡。', audio: 'https://example.test/sentence.mp3', image: '' }] : [],
      optionTopicIds: [99], unavailableOptionIds: [], optionsReady: true, options: [{ topicId: 99, word: 'accept' }],
    },
    aiContent: {
      commonMeanings: [{ partOfSpeech: 'v.', chinese: '避免' }],
      collocations: [{ collocationId: 'u1', phrase: 'avoid doing', chinese: '避免做某事', exampleEn: 'I avoid driving at night.', exampleCn: '我避免夜间开车。' }],
      exercises: [{ collocationId: 'u1', chinese: '她避免喝咖啡。', referenceEn: 'She avoids drinking coffee.', hint: '注意动词形式' }],
    },
  };
}

function fixture(t: TestContext, wordCount = 1) {
  const directory = mkdtempSync(join(tmpdir(), 'agent-summary-'));
  const filename = join(directory, 'study.sqlite');
  let profiles = openProfileRepository(filename);
  let profilesClosed = false;
  const database = new DatabaseSync(filename);
  profiles.selectBook(1, 77, '学习小结');
  const words = Array.from({ length: wordCount }, (_, index) => preparedWord(index + 11, index === 0));
  profiles.saveLearningRoute(1, 77, 1, '路线', words.map((word) => word.topicId));
  const profile = profiles.find(1)!;
  const preparing = profiles.sessions.start(1, profile)!;

  for (const word of words) {
    profiles.saveWordDetails(1, profile, word.details);
    profiles.saveWordAi(1, profile, word.topicId, word.aiContent);
  }

  let session = profiles.sessions.ready(1, profile, preparing.id, words);
  const command = (value: object) => ({ sessionId: session.id, expectedRevision: session.revision, bookRevision: 1, actionId: randomUUID(), ...value });
  const act = (value: object) => {
    session = profiles.sessions.action(1, command(value) as StudyAction);
  };
  const grade = (value = 'perfect', answer = 'She avoids drinking coffee.') => {
    const input = command({ answers: { u1: answer } }) as GradeCommand;
    const begun = profiles.sessions.beginGrade(1, input);
    session = profiles.sessions.finishGrade(1, input, begun.session.revision, {
      results: [{ collocationId: 'u1', grade: value, feedback: value === 'perfect' ? '意思准确。' : '一般现在时主语为she时，实义动词应使用第三人称单数。', suggestedEn: 'She avoids drinking coffee.' }],
    });
  };
  const toSpelling = () => {
    act({ type: 'next' });
    act({ type: 'next' });
  };
  const complete = () => {
    toSpelling();
    act({ type: 'spell', answer: 'avoid' });
    grade();
    act({ type: 'next' });
    act({ type: 'listen', topicId: 11 });
  };
  t.after(() => {
    database.close();
    if (!profilesClosed) {
      profiles.close();
    }
    rmSync(directory, { recursive: true, force: true });
  });

  return {
    filename, database, act, grade, toSpelling, complete,
    get profiles() { return profiles; },
    get session() { return session; },
    summary() { return profiles.summaries.get(1, session.id); },
    closeProfiles() {
      profiles.close();
      profilesClosed = true;
    },
    restart() {
      if (!profilesClosed) {
        profiles.close();
      }

      profiles = openProfileRepository(filename);
      profilesClosed = false;
      session = profiles.sessions.current(1, 77)!;
    },
  };
}

function teaching(summary: StudySummary): TeachingContent {
  const issue = summary.evidence.find((item) => item.grade === 'incorrect');
  const positive = summary.evidence.find((item) => item.grade === 'perfect');

  return {
    cards: issue ? [{
      id: 'lesson-1', kind: 'error', category: 'grammar', title: '第三人称单数', explanation: '一般现在时肯定句中，第三人称单数主语的实义动词通常使用第三人称单数形式。',
      reminder: '先看主语和时态。', exampleEn: 'He drinks tea every morning.', exampleCn: '他每天早晨喝茶。',
      examples: [{ evidenceId: issue.id, correctedEn: issue.expectedAnswer }], evidenceIds: [issue.id],
    }] : [],
    strengths: positive ? [{ text: '你已经有独立答对的记录。', evidenceIds: [positive.id] }] : [],
  };
}

test('summary restores both words, hinted and independent success, first/final translation and resource skips', (t) => {
  const f = fixture(t, 2);
  f.toSpelling();
  f.act({ type: 'spell', answer: 'aviod' });
  f.act({ type: 'hint' });
  f.act({ type: 'spell', answer: 'avoid' });
  f.act({ type: 'spell', answer: 'avoid' });
  f.grade('incorrect', 'She avoid coffee.');
  f.act({ type: 'hint', collocationId: 'u1' });
  f.grade();
  f.act({ type: 'next' });
  f.act({ type: 'listen', topicId: 99 });
  f.act({ type: 'listen', topicId: 11 });
  f.toSpelling();
  f.act({ type: 'skip', reason: 'missing_resource' });
  f.grade('acceptable', 'She avoid drinking coffee.');
  f.act({ type: 'next' });
  f.act({ type: 'skip', reason: 'missing_resource' });
  const summary = f.summary();
  assert.equal(summary.incompleteRecords, false);
  assert.deepEqual(summary.metrics, { spellingErrors: 1, listeningErrors: 1, translationErrors: 1, skippedStages: 2 });
  assert.deepEqual(summary.words[0]?.spelling, {
    attempts: 3, errors: 1, hintUsed: true, hintedCorrect: true, independentCorrect: true, skipped: false, skipReason: null,
  });
  assert.deepEqual(summary.words[0]?.listening, { attempts: 2, errors: 1, correct: true, skipped: false, skipReason: null });
  assert.deepEqual(summary.evidence.filter((item) => item.kind === 'listening').map((item) => [item.answer, item.expectedAnswer]), [
    ['accept', 'avoids'], ['avoids', 'avoids'],
  ]);
  assert.deepEqual(summary.words[0]?.translations[0]?.attempts.map((item) => item.grade), ['incorrect', 'perfect']);
  assert.equal(summary.words[0]?.translations[0]?.hintUsed, true);
  assert.equal(summary.words[1]?.spelling.skipped, true);
  assert.equal(summary.words[1]?.listening.skipped, true);
  assert.equal(summary.words[1]?.translations[0]?.attempts[0]?.grade, 'acceptable');
  const sameQuestion = summary.evidence.filter((item) => item.kind === 'translation' && item.topicId === 11);
  assert.equal(new Set(sameQuestion.map((item) => item.questionId)).size, 1);
  f.restart();
  assert.deepEqual(f.summary(), summary);

  const actions = f.database.prepare("SELECT * FROM user_agent_study_action WHERE status = 'complete'").all().map((row) => ({
    actionId: String(row.action_id), requestJson: row.request_json, resultJson: row.result_json,
  }));
  const rebuilt = buildStudySummary(f.session, summary.completedAt, [...actions, ...actions]);
  assert.deepEqual(rebuilt.metrics, summary.metrics);
});

test('missing or corrupt receipts report unknown counts while preserving proven successful answers', (t) => {
  const f = fixture(t);
  f.complete();
  const action = f.database.prepare("SELECT action_id FROM user_agent_study_action WHERE json_extract(request_json, '$.type') = 'next' LIMIT 1").get();
  f.database.prepare("UPDATE user_agent_study_action SET result_json = '{}' WHERE action_id = ?").run(String(action?.action_id));
  const summary = f.summary();
  assert.equal(summary.incompleteRecords, true);
  assert.equal(summary.metrics.spellingErrors, null);
  assert.equal(summary.words[0]?.recorded, false);
  assert.equal(summary.words[0]?.spelling.independentCorrect, true);
  assert.equal(summary.words[0]?.listening.correct, true);
  assert.equal(summary.words[0]?.translations[0]?.attempts.length, 1);
  f.database.prepare('DELETE FROM user_agent_study_action').run();
  const missing = f.summary();
  assert.equal(missing.words[0]?.spelling.attempts, null);
  assert.equal(missing.words[0]?.spelling.hintUsed, null);
  assert.equal(missing.words[0]?.translations[0]?.attempts.length, 0);
});

test('teaching rejects invented/duplicate evidence and unsupported strengths; corrupt cache only hides teaching', (t) => {
  const f = fixture(t);
  f.toSpelling();
  f.act({ type: 'spell', answer: 'avoid' });
  f.grade('incorrect', 'She avoid coffee.');
  f.grade();
  f.act({ type: 'next' });
  f.act({ type: 'listen', topicId: 11 });
  const summary = f.summary();
  const valid = teaching(summary);
  assert.deepEqual(validateTeachingContent(valid, summary), valid);
  const card = valid.cards[0]!;
  assert.throws(() => validateTeachingContent({ ...valid, cards: [{ ...card, evidenceIds: ['invented'] }] }, summary), /引用/);
  assert.throws(() => validateTeachingContent({ ...valid, cards: [{ ...card, evidenceIds: [card.evidenceIds[0], card.evidenceIds[0]] }] }, summary), /引用/);
  assert.throws(() => validateTeachingContent({ ...valid, strengths: [{ text: '全部正确', evidenceIds: card.evidenceIds }] }, summary), /引用/);
  const begun = f.profiles.summaries.begin(1, summary.sessionId);
  f.profiles.summaries.finish(summary.sessionId, begun.attemptId, valid);
  assert.equal(f.summary().teaching.status, 'ready');
  f.database.prepare('UPDATE user_agent_study_summary SET content = ?').run(JSON.stringify({ ...valid, cards: [{ ...card, evidenceIds: ['invented'] }] }));
  const corrupted = f.summary();
  assert.equal(corrupted.teaching.status, 'failed');
  assert.equal(corrupted.totalWords, 1);
  assert.equal(corrupted.words[0]?.recorded, true);
  assert.equal(corrupted.teaching.cards.length, 0);
});

test('history cursor visits every batch without duplicates and enforces account ownership', (t) => {
  const f = fixture(t);
  f.complete();
  const timestamp = '2026-11-30T01:00:00.000Z';
  const insert = f.database.prepare('INSERT INTO user_agent_study_session VALUES (?, ?, ?, ?, ?, ?, ?)');

  for (let index = 0; index < 22; index++) {
    const id = randomUUID();
    insert.run(id, 1, 77, 'completed', JSON.stringify({ ...f.session, id }), timestamp, timestamp);
  }

  const otherBook = randomUUID();
  insert.run(otherBook, 1, 88, 'completed', JSON.stringify({ ...f.session, id: otherBook, bookId: 88 }), timestamp, timestamp);
  const first = f.profiles.summaries.list(1, 77, null);
  assert.equal(first.items.length, 20);
  assert.ok(first.nextCursor);
  const newest = randomUUID();
  insert.run(newest, 1, 77, 'completed', JSON.stringify({ ...f.session, id: newest }), '2026-12-01T01:00:00.000Z', '2026-12-01T01:00:00.000Z');
  const second = f.profiles.summaries.list(1, 77, first.nextCursor);
  assert.equal(second.items.length, 3);
  assert.equal(second.nextCursor, null);
  assert.equal(new Set([...first.items, ...second.items].map((item) => item.sessionId)).size, 23);
  assert.equal(f.profiles.summaries.list(1, 88, null).items.length, 1);
  assert.equal(f.profiles.summaries.list(2, 77, null).items.length, 0);
  assert.throws(() => f.profiles.summaries.get(2, f.session.id), /不存在/);
  assert.throws(() => f.profiles.summaries.list(1, 77, 'bad-cursor'), /分页/);
  f.profiles.selectBook(1, 88, '另一本');
  assert.equal(f.profiles.summaries.get(1, f.session.id).bookId, 77);
});

test('interrupted teaching is recovered as failed and a stale attempt cannot overwrite a retry', (t) => {
  const f = fixture(t);
  f.complete();
  const first = f.profiles.summaries.begin(1, f.session.id);
  f.restart();
  assert.equal(f.summary().teaching.status, 'failed');
  const retry = f.profiles.summaries.begin(1, f.session.id);
  assert.throws(() => f.profiles.summaries.finish(f.session.id, first.attemptId, { cards: [], strengths: [] }), /已变化/);
  f.profiles.summaries.finish(f.session.id, retry.attemptId, { cards: [], strengths: [] });
  assert.equal(f.summary().teaching.status, 'ready');
});

async function listen(server: Server): Promise<URL> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  return new URL(`http://127.0.0.1:${address.port}/`);
}

async function httpFixture(t: TestContext, f: ReturnType<typeof fixture>, generator: StudySummaryGenerator, timeoutMs = 10_000) {
  const helper = createServer((request, response) => response.end(JSON.stringify({ code: 200, data: { user: { id: request.headers.access_token === 'other' ? 2 : 1 } } })));
  const helperUrl = await listen(helper);
  const agent = createAgentServer(helperUrl, f.profiles, { summaryGenerator: generator, summaryTimeoutMs: timeoutMs, heartbeatMs: 10 });
  const url = await listen(agent);
  t.after(async () => {
    for (const server of [agent, helper]) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  const path = `api/learning-agent/profile/study-summaries/${f.session.id}`;

  return {
    agent, url,
    get: (token = 'test') => fetch(new URL(path, url), { headers: { access_token: token } }),
    generate: (signal?: AbortSignal) => fetch(new URL(`${path}/generate`, url), { method: 'POST', headers: { access_token: 'test' }, signal }),
  };
}

test('HTTP generation shares concurrent viewers, survives disconnects, and returns cached teaching', async (t) => {
  const f = fixture(t);
  f.complete();
  let calls = 0;
  let resolveGeneration: (value: unknown) => void = () => {};
  const http = await httpFixture(t, f, async () => {
    calls++;

    return new Promise((resolve) => { resolveGeneration = resolve; });
  });
  const abort = new AbortController();
  const first = await http.generate(abort.signal);
  assert.equal(first.status, 200);
  const firstReading = first.text().catch(() => 'disconnected');
  const second = await http.generate();
  abort.abort();
  resolveGeneration(teaching(f.summary()));
  const text = await second.text();
  assert.match(text, /event: done/);
  assert.match(text, /ready/);
  await firstReading;
  assert.equal(calls, 1);
  assert.match(await (await http.generate()).text(), /event: done/);
  assert.equal(calls, 1);
  assert.equal((await http.get('other')).status, 404);
  const basic = await (await http.get()).json();
  assert.equal(basic.data.teaching.status, 'ready');
  const history = await (await fetch(new URL('api/learning-agent/profile/study-summaries?bookId=77', http.url), { headers: { access_token: 'test' } })).json();
  assert.equal(history.data.items.length, 1);
  assert.equal((await fetch(new URL('api/learning-agent/profile/study-summaries?bookId=0', http.url), { headers: { access_token: 'test' } })).status, 400);
});

test('HTTP failure preserves basic results and retries only on an explicit generate request', async (t) => {
  const f = fixture(t);
  f.complete();
  let calls = 0;
  const http = await httpFixture(t, f, async () => {
    calls++;

    return calls === 1 ? { cards: [{ id: 'invalid' }], strengths: [] } : teaching(f.summary());
  });
  assert.match(await (await http.generate()).text(), /event: error/);
  const failed = await (await http.get()).json();
  assert.equal(failed.data.teaching.status, 'failed');
  assert.equal(failed.data.words.length, 1);
  await http.get();
  assert.equal(calls, 1);
  assert.match(await (await http.generate()).text(), /event: done/);
  assert.equal(calls, 2);
});

test('HTTP timeout and server close settle generators even when a model ignores its abort signal', async (t) => {
  const f = fixture(t);
  f.complete();
  const http = await httpFixture(t, f, async () => new Promise(() => {}), 30);
  assert.match(await (await http.generate()).text(), /504/);
  assert.equal(f.summary().teaching.status, 'failed');
  const response = await http.generate();
  const reading = response.text();
  http.agent.once('close', () => f.closeProfiles());
  await new Promise<void>((resolve) => http.agent.close(() => resolve()));
  assert.match(await reading, /503/);
  f.restart();
  assert.equal(f.summary().teaching.status, 'failed');
});

test('summary model uses the saved evidence, no exercises, and the configured OpenAI-compatible stream', async (t) => {
  const f = fixture(t);
  f.toSpelling();
  f.act({ type: 'spell', answer: 'avoid' });
  f.grade('incorrect', 'She avoid coffee.');
  f.grade();
  f.act({ type: 'next' });
  f.act({ type: 'listen', topicId: 11 });
  const summary = f.summary();
  let captured: Record<string, unknown> | null = null;
  const model = createServer(async (request, response) => {
    const chunks: Buffer[] = [];

    for await (const chunk of request) {
      chunks.push(Buffer.from(chunk));
    }

    captured = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify(teaching(summary)) }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  const url = await listen(model);
  t.after(async () => {
    model.closeAllConnections();
    await new Promise<void>((resolve) => model.close(() => resolve()));
  });
  const generator = createStudySummaryGenerator({ baseURL: url.href, apiKey: 'fixture', model: 'fixture' });
  const output = await generator(summary, new AbortController().signal);
  assert.deepEqual(validateTeachingContent(output, summary), teaching(summary));
  assert.ok(captured);
  const messages = (captured as Record<string, unknown>).messages as { role: string; content: string }[];
  assert.match(messages[0]!.content, /不生成巩固题/);
  assert.match(messages[0]!.content, /不重新判分/);
  assert.match(messages[0]!.content, /questionId/);
  const input = JSON.parse(messages[1]!.content);
  assert.deepEqual(input.evidence, summary.evidence);
  assert.equal((captured as Record<string, unknown>).stream, true);
});
