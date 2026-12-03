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
import { openRepositories, createAgentServer } from '../src/bootstrap.js';
import { prepareWord } from '../src/modules/words/preparation.js';
import type { PreparedWord } from '../src/modules/words/content.js';
import { translationExercises } from '../src/modules/words/content.js';
import { clozeSentence, reviewContentSchema, validateReviewContent } from '../src/modules/words/review.js';
import type { ReviewContent } from '../src/modules/words/review.js';
import type { ClozeCommand, StudyAction } from '../src/modules/study/session.js';
import type { HelperClient } from '../src/infrastructure/helper/client.js';

function word(topicId: number, count = 2): PreparedWord {
  return {
    topicId,
    details: {
      version: 2, topicId, topicKey: { topic_id: topicId, word_level_id: 77, tag_id: 1 }, word: 'wood',
      accentUk: '/wʊd/', accentUs: '/wʊd/', audioUk: '', audioUs: '/wood.mp3',
      meanings: [{ partOfSpeech: 'n.', chinese: '木材；树林' }], sentences: [], phrases: [], variants: ['woods'],
      optionTopicIds: [], options: [], unavailableOptionIds: [], optionsReady: false,
    },
    aiContent: {
      commonMeanings: [{ partOfSpeech: 'n.', chinese: '木材；树林' }],
      collocations: Array.from({ length: count }, (_, i) => ({
        collocationId: `u${i}`, phrase: i === 0 ? 'in the woods' : 'made of wood', chinese: '常见用法',
        exampleEn: `They saw ${i + 1} birds in the woods.`, exampleCn: '他们在树林里看到了鸟。',
      })),
      exercises: Array.from({ length: count }, (_, i) => ({
        collocationId: `u${i}`, chinese: '桌子是木头做的。', referenceEn: `The table is made of wood number ${i}.`, hint: '注意介词',
      })),
    },
  };
}

function review(source = word(1)): ReviewContent {
  return {
    clozeExercises: source.aiContent.collocations.map((item, i) => ({
      collocationId: item.collocationId, chinese: '我们去树林里散步。',
      parts: [`We went for walk number ${i} `, ' the ', '.'], answers: ['in', 'woods'],
    })),
    exercises: source.aiContent.collocations.map((item, i) => ({
      collocationId: item.collocationId, chinese: '我们明天在树林里野餐。',
      referenceEn: `We will have picnic number ${i} in the woods tomorrow.`, hint: '注意地点表达',
    })),
  };
}

function fixture(t: TestContext, newCount = 0, reviewCount = 1) {
  const directory = mkdtempSync(join(tmpdir(), 'agent-review-'));
  const filename = join(directory, 'test.sqlite');
  let repositories = openRepositories(filename);
  const database = new DatabaseSync(filename);
  repositories.profiles.selectBook(1, 77, 'test');
  repositories.profiles.savePlan(1, newCount, reviewCount);
  repositories.books.save({ bookId: 77, name: 'test', introduction: '' }, { rationale: 'test', topicIds: [1, 2, 3, 4, 5, 6] });
  const snapshot = repositories.profiles.find(1)!;
  const seed = (id: number, updated = '2026-01-01T00:00:00.000Z', learned = 1) => {
    const prepared = word(id);
    repositories.words.saveWordDetails(1, snapshot, prepared.details);
    repositories.words.saveWordAi(1, snapshot, id, prepared.aiContent);
    database.prepare('UPDATE user_agent_word_learning SET learning_count = ?, updated_at = ? WHERE topic_id = ?').run(learned, updated, id);
    return prepared;
  };
  seed(1);
  const start = () => repositories.sessions.start(1, repositories.profiles.find(1)!)!;
  const context = () => {
    const session = repositories.sessions.current(1, 77)!;
    return { sessionId: session.id, bookRevision: 1, expectedRevision: session.revision, actionId: randomUUID() };
  };
  const act = (payload: object) => repositories.sessions.action(1, { ...context(), ...payload } as StudyAction);
  const gradeCloze = (wrong = false) => {
    const session = repositories.sessions.current(1, 77)!;
    const command: ClozeCommand = { ...context(), type: 'grade_cloze', answers: { u0: ['IN', 'wood'], u1: ['in', 'woods'] } };
    const started = repositories.sessions.beginGrade(1, command);
    const output = { results: session.words[0]!.aiContent.collocations.map((item, i) => ({
      collocationId: item.collocationId, correct: !(wrong && i === 0), feedback: wrong && i === 0 ? '介词应为 in。' : '不应显示的正确批注',
    })) };
    const result = repositories.sessions.finishGrade(1, command, started.session.revision, output);
    return { command, result, output, revision: started.session.revision };
  };
  const gradeTranslation = () => {
    const session = repositories.sessions.current(1, 77)!;
    const current = session.words[session.currentIndex]!;
    const exercises = translationExercises(current);
    const command = { ...context(), answers: Object.fromEntries(exercises.map((item) => [item.collocationId, item.referenceEn])) };
    const started = repositories.sessions.beginGrade(1, command);
    return repositories.sessions.finishGrade(1, command, started.session.revision, { results: exercises.map((item) => ({
      collocationId: item.collocationId, grade: 'perfect', feedback: '正确', suggestedEn: item.referenceEn,
    })) });
  };
  t.after(() => { database.close(); repositories.close(); rmSync(directory, { recursive: true, force: true }); });
  return {
    get repositories() { return repositories; }, database, snapshot, seed, start, context, act, gradeCloze, gradeTranslation,
    get session() { return repositories.sessions.current(1, 77)!; },
    restart() { repositories.close(); repositories = openRepositories(filename); },
    async prepare() {
      const session = repositories.sessions.current(1, 77)!;
      return prepareWord({
        userId: 1, token: 'test', snapshot, repositories, helper: {} as HelperClient, generate: async () => { throw Error('new generator called'); },
        generateReview: async (_, source) => { assert.deepEqual(source, word(1).aiContent); return review(); },
        signal: new AbortController().signal, sessionId: session.id, topicId: session.topicIds[session.currentIndex]!, onUpdate: () => {},
      });
    },
  };
}

test('review selection uses the Beijing boundary, skips corrupt history, preserves order and freezes existing batches', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-02T23:30:00Z') });
  const f = fixture(t, 0, 3);
  f.seed(2, '2025-01-01T00:00:00.000Z');
  f.database.prepare('UPDATE user_agent_word_learning SET last_ai_content = ? WHERE topic_id = 2').run('{bad');
  f.seed(4, '2026-12-02T15:59:59.999Z');
  f.seed(3, '2026-12-02T15:59:59.999Z');
  f.seed(5, '2026-12-02T16:00:00.000Z');
  f.seed(6, '2025-01-01T00:00:00.000Z', 0);
  f.database.prepare(`INSERT INTO user_agent_word_learning
    (user_id, book_id, topic_id, word, learning_count, last_ai_content, created_at, updated_at)
    SELECT 2, book_id, 99, word, 1, last_ai_content, created_at, '2020-01-01T00:00:00.000Z' FROM user_agent_word_learning WHERE topic_id = 1`).run();
  const selected = f.start();
  assert.deepEqual(selected.reviewTopicIds, [1, 3, 4]);
  assert.deepEqual(selected.topicIds, [1, 3, 4]);
  f.repositories.profiles.savePlan(1, 0, 1);
  assert.equal(f.start().id, selected.id);
  assert.deepEqual(f.session.reviewTopicIds, [1, 3, 4]);
});

test('review generation covers every original collocation and rejects duplicate sentences and malformed blanks', () => {
  for (const count of [1, 2, 3]) {
    const source = word(1, count);
    const valid = review(source);
    assert.equal(validateReviewContent(valid, source.aiContent).clozeExercises.length, count);
    const duplicate = structuredClone(valid);
    duplicate.exercises[0]!.referenceEn = `  ${source.aiContent.collocations[0]!.exampleEn.toUpperCase()} `;
    assert.throws(() => validateReviewContent(duplicate, source.aiContent));
    duplicate.exercises[0]!.referenceEn = source.aiContent.exercises[0]!.referenceEn;
    assert.throws(() => validateReviewContent(duplicate, source.aiContent));
    duplicate.exercises[0]!.referenceEn = valid.clozeExercises[0]!.parts.map((part, i) => part + (valid.clozeExercises[0]!.answers[i] ?? '')).join('');
    assert.throws(() => validateReviewContent(duplicate, source.aiContent));
    const missing = structuredClone(valid); missing.clozeExercises.pop();
    assert.throws(() => validateReviewContent(missing, source.aiContent));
    const malformed = structuredClone(valid); malformed.clozeExercises[0]!.parts.pop();
    assert.throws(() => validateReviewContent(malformed, source.aiContent));
  }
});

test('cloze generation accepts guided two-blank questions, three adjacent blanks, and four blanks separated by words', () => {
  const source = word(1, 1);
  const content = review(source);
  assert.equal(validateReviewContent(content, source.aiContent).clozeExercises[0]!.answers.length, 2);
  const exercise = content.clozeExercises[0]!;
  exercise.parts = ['She ', ' ', ' ', ' swim.'];
  exercise.answers = ['is', 'able', 'to'];
  assert.equal(validateReviewContent(content, source.aiContent).clozeExercises[0]!.answers.length, 3);
  exercise.parts = ['They ', ' ', ' to ', ' a ', '.'];
  exercise.answers = ['are', 'able', 'build', 'house'];
  assert.equal(validateReviewContent(content, source.aiContent).clozeExercises[0]!.answers.length, 4);
});

test('long collocations can preserve their middle words as in the be able to do sth example', () => {
  const source = word(1, 1);
  source.aiContent.collocations[0]!.phrase = 'be able to do sth';
  const content = review(source);
  content.clozeExercises[0] = {
    collocationId: 'u0', chinese: '她能够做到这件事。', parts: ['She ', ' ', ' to do ', '.'], answers: ['is', 'able', 'it'],
  };
  const exercise = validateReviewContent(content, source.aiContent).clozeExercises[0]!;
  assert.equal(clozeSentence(exercise), 'She is able to do it.');
  assert.equal(exercise.parts.join('_'), 'She _ _ to do _.');
});

test('cloze generation rejects excessive blanks, punctuation-only breaks, multiword answers and fully hidden sentences', () => {
  const source = word(1, 1);
  for (const separator of [' ', '\t', ' , ', ' - ']) {
    const content = review(source);
    content.clozeExercises[0]!.parts = ['She ', separator, separator, separator, ' today.'];
    content.clozeExercises[0]!.answers = ['is', 'able', 'to', 'help'];
    assert.throws(() => validateReviewContent(content, source.aiContent), /连续空位/);
  }
  const excessive = review(source);
  excessive.clozeExercises[0]!.parts = ['We ', ' a ', ' to ', ' the ', ' with ', '.'];
  excessive.clozeExercises[0]!.answers = ['take', 'walk', 'visit', 'woods', 'friends'];
  assert.equal(reviewContentSchema.safeParse(excessive).success, true, 'legacy snapshots stay readable');
  assert.throws(() => validateReviewContent(excessive, source.aiContent), /最多4个空/);
  const multiword = review(source);
  multiword.clozeExercises[0]!.answers[0] = 'walk in';
  assert.throws(() => validateReviewContent(multiword, source.aiContent), /一个单词/);
  const hidden = review(source);
  hidden.clozeExercises[0]!.parts = ['', ' ', '.'];
  assert.throws(() => validateReviewContent(hidden, source.aiContent), /英文句子提示/);
});

test('preparation generates once, snapshots old content, skips listening resources and leaves word cache and timestamps intact', async (t) => {
  const f = fixture(t);
  f.start();
  const before = f.database.prepare('SELECT * FROM user_agent_word_learning WHERE topic_id = 1').get();
  const prepared = await f.prepare();
  assert.ok(prepared.reviewContent);
  assert.equal(f.session.stage, 'spelling');
  assert.equal(f.session.listening, null);
  assert.deepEqual(f.database.prepare('SELECT * FROM user_agent_word_learning WHERE topic_id = 1').get(), before);
  assert.deepEqual(await f.prepare(), prepared);
  assert.equal(f.session.revision, 1);
});

test('failed spelling retries, hinted answers require independent success, cloze errors review all usages, pure review creates no summary', async (t) => {
  const f = fixture(t); f.start(); await f.prepare();
  assert.equal(f.act({ type: 'spell', answer: 'wrong' }).stage, 'spelling');
  f.act({ type: 'hint' });
  assert.equal(f.act({ type: 'spell', answer: 'wood' }).stage, 'spelling');
  assert.equal(f.act({ type: 'spell', answer: 'wood' }).stage, 'cloze');
  const { command, result } = f.gradeCloze(true);
  assert.equal(result.stage, 'cloze_feedback');
  assert.equal(result.clozeGrades[1]!.feedback, '');
  assert.equal(f.repositories.sessions.beginGrade(1, command).replay, true);
  assert.throws(() => f.act({ type: 'save_draft', spelling: '', translations: {}, clozeAnswers: {} }), /阶段/);
  f.restart();
  assert.equal(f.session.clozeAnswers.u0?.[0], 'IN');
  assert.equal(f.act({ type: 'next' }).stage, 'review_usage');
  f.act({ type: 'next' }); f.restart();
  assert.equal(f.session.collocationIndex, 1);
  assert.equal(f.act({ type: 'next' }).stage, 'translation');
  f.gradeTranslation();
  const next = { ...f.context(), type: 'next' as const };
  assert.equal(f.repositories.sessions.action(1, next).status, 'completed');
  f.repositories.sessions.action(1, next);
  assert.equal(f.database.prepare('SELECT COUNT(*) AS n FROM user_agent_learning_record').get()?.n, 0);
  const record = f.database.prepare('SELECT learning_count, error_count, updated_at FROM user_agent_word_learning WHERE topic_id = 1').get();
  assert.equal(record?.learning_count, 2);
  assert.equal(record?.error_count, 2);
  assert.notEqual(record?.updated_at, '2026-01-01T00:00:00.000Z');
});

test('all-correct cloze bypasses usage review and mixed summaries contain only correctly mapped new-word evidence', async (t) => {
  const f = fixture(t, 1); f.start(); await f.prepare();
  const newWord = word(2);
  f.repositories.words.saveWordDetails(1, f.snapshot, newWord.details);
  f.repositories.words.saveWordAi(1, f.snapshot, 2, newWord.aiContent);
  f.repositories.sessions.savePreparedWord(1, f.snapshot, f.session.id, newWord);
  f.act({ type: 'spell', answer: 'wood' }); f.gradeCloze();
  assert.equal(f.act({ type: 'next' }).stage, 'translation');
  f.gradeTranslation(); assert.equal(f.act({ type: 'next' }).stage, 'basic');
  f.act({ type: 'next' }); f.act({ type: 'next' }); f.act({ type: 'next' });
  f.act({ type: 'spell', answer: 'wood' }); f.gradeTranslation();
  f.act({ type: 'next' }); f.act({ type: 'skip', reason: 'missing_resource' });
  const summary = f.repositories.summaries.get(1, f.session.id);
  assert.deepEqual(summary.newTopicIds, [2]); assert.deepEqual(summary.reviewTopicIds, []);
  assert.equal(summary.totalWords, 1); assert.equal(summary.incompleteRecords, false);
  assert.ok(summary.evidence.length >= 3 && summary.evidence.every((item) => item.topicId === 2));
});

test('incomplete or malformed cloze submissions preserve progress; restart releases grading for retry without duplicate errors', async (t) => {
  const f = fixture(t); f.start(); await f.prepare(); f.act({ type: 'spell', answer: 'wood' });
  assert.throws(() => f.repositories.sessions.beginGrade(1, { ...f.context(), type: 'grade_cloze', answers: { u0: ['in'] } }), /全部/);
  const command: ClozeCommand = { ...f.context(), type: 'grade_cloze', answers: { u0: ['in', 'woods'], u1: ['in', 'woods'] } };
  const started = f.repositories.sessions.beginGrade(1, command);
  assert.throws(() => f.repositories.sessions.finishGrade(1, command, started.session.revision, { results: [] }), /无效/);
  f.restart(); assert.equal(f.session.grading, false); assert.equal(f.session.stage, 'cloze');
  assert.deepEqual(f.session.clozeAnswers, command.answers);
  f.gradeCloze(); assert.equal(f.session.clozeGrades.length, 2);
  assert.equal(f.database.prepare('SELECT error_count FROM user_agent_word_learning WHERE topic_id = 1').get()?.error_count, 0);
});

async function listen(server: Server) {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

test('HTTP cloze grading is a separate authenticated stream with idempotent receipts and no translation call', async (t) => {
  const f = fixture(t); f.start(); await f.prepare(); f.act({ type: 'spell', answer: 'wood' });
  const helper = createServer((_, response) => response.end(JSON.stringify({ code: 200, data: { user: { id: 1 } } })));
  const base = await listen(helper); let calls = 0;
  const agent = createAgentServer(new URL(base), f.repositories, {
    clozeGrader: async (_, answers) => { calls++; return { results: Object.keys(answers).map((id) => ({ collocationId: id, correct: true, feedback: '' })) }; },
    translationGrader: async () => { throw Error('translation should not run'); },
  });
  const url = await listen(agent);
  t.after(async () => { await new Promise<void>((resolve) => agent.close(() => resolve())); await new Promise<void>((resolve) => helper.close(() => resolve())); });
  const command: ClozeCommand = { ...f.context(), type: 'grade_cloze', answers: { u0: ['IN', 'wood'], u1: ['in', 'woods'] } };
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await fetch(`${url}/api/learning-agent/profile/study-session/grade-cloze`, {
      method: 'POST', headers: { access_token: 'test', 'content-type': 'application/json' }, body: JSON.stringify(command),
    });
    assert.equal(result.status, 200); assert.match(await result.text(), /event: done/);
  }
  assert.equal(calls, 1);
});

test('review audio exceptions can skip spelling without counting an error', async (t) => {
  const f = fixture(t); f.start();
  const prepared = word(1); prepared.details.audioUs = '';
  f.database.prepare('UPDATE user_agent_word_learning SET word_details = ? WHERE topic_id = 1').run(JSON.stringify(prepared.details));
  await f.prepare();
  assert.equal(f.act({ type: 'skip', reason: 'missing_resource' }).stage, 'cloze');
  assert.equal(f.session.skips.length, 1);
  assert.equal(f.database.prepare('SELECT error_count FROM user_agent_word_learning WHERE topic_id = 1').get()?.error_count, 0);
});

test('legacy sessions default to new-word mode and are not reselected after enabling review', (t) => {
  const f = fixture(t, 1, 0);
  const original = f.start();
  const legacy = JSON.parse(String(f.database.prepare('SELECT state FROM user_agent_study_session').get()?.state));
  delete legacy.reviewTopicIds; delete legacy.clozeAnswers; delete legacy.clozeGrades;
  f.database.prepare('UPDATE user_agent_study_session SET state = ?').run(JSON.stringify(legacy));
  f.restart(); f.repositories.profiles.savePlan(1, 1, 5);
  assert.equal(f.start().id, original.id);
  assert.deepEqual(f.session.reviewTopicIds, []);
  assert.deepEqual(f.session.clozeAnswers, {});
  assert.deepEqual(f.session.topicIds, [2]);
});

test('no candidates and zero new words produce no empty batch', (t) => {
  const f = fixture(t);
  f.database.prepare('UPDATE user_agent_word_learning SET updated_at = ?').run(new Date().toISOString());
  assert.equal(f.start(), null);
  assert.equal(f.database.prepare('SELECT COUNT(*) AS n FROM user_agent_study_session').get()?.n, 0);
});
