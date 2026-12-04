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
import { gradeCloze as evaluateCloze, normalizeClozeAnswer } from '../src/modules/study/cloze.js';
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
    const command: ClozeCommand = {
      ...context(), type: 'grade_cloze', answers: { u0: ['IN', wrong ? 'wood' : ' WOODS！ '], u1: ['in', 'woods'] },
    };
    const started = repositories.sessions.beginGrade(1, command);
    const output = evaluateCloze(session.words[session.currentIndex]!, command.answers);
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

test('review generation requires only cloze questions, covers every collocation and accepts legacy translation fields', () => {
  for (const count of [1, 2, 3]) {
    const source = word(1, count);
    const valid = review(source);
    assert.equal(validateReviewContent(valid, source.aiContent).clozeExercises.length, count);
    assert.deepEqual(validateReviewContent({ ...valid, exercises: source.aiContent.exercises }, source.aiContent), valid);
    assert.deepEqual(translationExercises({ ...source, reviewContent: valid }), []);
    const duplicate = structuredClone(valid);
    duplicate.clozeExercises.push(duplicate.clozeExercises[0]!);
    assert.throws(() => validateReviewContent(duplicate, source.aiContent));
    const missing = structuredClone(valid); missing.clozeExercises.pop();
    assert.throws(() => validateReviewContent(missing, source.aiContent));
    const malformed = structuredClone(valid); malformed.clozeExercises[0]!.parts.pop();
    assert.throws(() => validateReviewContent(malformed, source.aiContent));
  }
});

test('cloze comparison ignores case and every non-English character without tolerating word-form changes', () => {
  assert.equal(normalizeClozeAnswer('  Don’t-1中 GO! '), 'dontgo');
  const cases = [
    ['visit', ' VISIT！ ', true], ['visit', 'v i-s1中it', true],
    ["don't", 'DON’T', true], ['well-known', 'well known', true],
    ['woods', 'wood', false], ['wants', 'want', false], ['visit', 'look', false],
    ['visit', 'visiit', false], ['visit', '123！中文', false], ['visit', '', false],
  ] as const;

  for (const [expected, submitted, correct] of cases) {
    const prepared = { ...word(1, 1), reviewContent: {
      clozeExercises: [{ collocationId: 'u0', chinese: '填空', parts: ['We ', ' today.'], answers: [expected] }],
    } };
    const result = evaluateCloze(prepared, { u0: [submitted] }).results[0]!;
    assert.equal(result.correct, correct, `${submitted} compared with ${expected}`);
    assert.equal(result.feedback, correct ? '' : `第1空应填 ${expected}。`);
  }

  const prepared = { ...word(1), reviewContent: review() };
  const result = evaluateCloze(prepared, { u0: ['at', 'wood'], u1: ['IN', 'woods。'] });
  assert.deepEqual(result.results, [
    { collocationId: 'u0', correct: false, feedback: '第1空应填 in。第2空应填 woods。' },
    { collocationId: 'u1', correct: true, feedback: '' },
  ]);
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

test('failed spelling retries, hints require independent success and wrong cloze completes after confirmation without a summary', async (t) => {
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
  const next = { ...f.context(), type: 'next' as const };
  assert.equal(f.repositories.sessions.action(1, next).status, 'completed');
  f.repositories.sessions.action(1, next);
  assert.equal(f.database.prepare('SELECT COUNT(*) AS n FROM user_agent_learning_record').get()?.n, 0);
  const record = f.database.prepare('SELECT learning_count, error_count, updated_at FROM user_agent_word_learning WHERE topic_id = 1').get();
  assert.equal(record?.learning_count, 2);
  assert.equal(record?.error_count, 2);
  assert.notEqual(record?.updated_at, '2026-01-01T00:00:00.000Z');
});

test('all-correct cloze advances straight to a new word and mixed summaries contain only new-word evidence', async (t) => {
  const f = fixture(t, 1); f.start(); await f.prepare();
  const newWord = word(2);
  f.repositories.words.saveWordDetails(1, f.snapshot, newWord.details);
  f.repositories.words.saveWordAi(1, f.snapshot, 2, newWord.aiContent);
  f.repositories.sessions.savePreparedWord(1, f.snapshot, f.session.id, newWord);
  f.act({ type: 'spell', answer: 'wood' }); f.gradeCloze();
  assert.equal(f.act({ type: 'next' }).stage, 'basic');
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

for (const stage of ['review_usage', 'translation', 'feedback']) {
  test(`legacy review ${stage} resumes at saved cloze feedback without rewriting counters`, async (t) => {
    const f = fixture(t); f.start(); await f.prepare(); f.act({ type: 'spell', answer: 'wood' }); f.gradeCloze(true);
    const legacy = { ...f.session, stage, translations: { u0: 'Old translation.' }, translationHints: ['u0'] };
    const saved = structuredClone(legacy.clozeGrades);
    f.database.prepare('UPDATE user_agent_study_session SET state = ?').run(JSON.stringify(legacy));
    const before = f.database.prepare('SELECT learning_count, error_count, updated_at FROM user_agent_word_learning WHERE topic_id = 1').get();
    f.restart();
    assert.equal(f.session.stage, 'cloze_feedback');
    assert.equal(f.session.revision, legacy.revision + 1);
    assert.deepEqual(f.session.clozeGrades, saved);
    assert.deepEqual(f.session.clozeAnswers, legacy.clozeAnswers);
    assert.deepEqual(f.session.translations, {});
    assert.deepEqual(f.session.translationHints, []);
    assert.deepEqual(f.database.prepare('SELECT learning_count, error_count, updated_at FROM user_agent_word_learning WHERE topic_id = 1').get(), before);
    f.restart();
    assert.equal(f.session.revision, legacy.revision + 1);
    assert.equal(f.act({ type: 'next' }).status, 'completed');
    assert.equal(f.database.prepare('SELECT learning_count FROM user_agent_word_learning WHERE topic_id = 1').get()?.learning_count, 2);
  });

  test(`legacy review ${stage} with incomplete results returns to cloze and preserves partial input`, async (t) => {
    const f = fixture(t); f.start(); await f.prepare(); f.act({ type: 'spell', answer: 'wood' });
    const legacy = { ...f.session, stage, clozeAnswers: { u0: ['IN'], u1: ['in', 'woods'] } };
    f.database.prepare('UPDATE user_agent_study_session SET state = ?').run(JSON.stringify(legacy));
    assert.throws(() => f.repositories.sessions.beginGrade(1, { ...f.context(), answers: { u0: 'No translation.' } }), /无法提交翻译/);
    f.restart();
    assert.equal(f.session.stage, 'cloze');
    assert.deepEqual(f.session.clozeAnswers, { u0: ['IN', ''], u1: ['in', 'woods'] });
    assert.deepEqual(f.session.clozeGrades, []);
    assert.throws(() => f.act({ type: 'next' }), /阶段/);
    f.gradeCloze();
    assert.equal(f.act({ type: 'next' }).status, 'completed');
  });
}

test('legacy review spelling drafts drop translation fields once and preserve spelling feedback', async (t) => {
  const f = fixture(t); f.start(); await f.prepare(); f.act({ type: 'spell', answer: 'wrong' });
  const legacy = { ...f.session, translations: { u0: '', u1: '' } };
  f.database.prepare('UPDATE user_agent_study_session SET state = ?').run(JSON.stringify(legacy));
  f.restart();
  assert.equal(f.session.stage, 'spelling');
  assert.equal(f.session.lastAnswer, 'incorrect');
  assert.equal(f.session.revision, legacy.revision + 1);
  assert.deepEqual(f.session.translations, {});
  f.act({ type: 'save_draft', spelling: 'wo', translations: {} });
  assert.equal(f.session.spelling, 'wo');
});

async function listen(server: Server) {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

test('HTTP cloze grading is a separate authenticated stream with idempotent receipts and no translation call', async (t) => {
  const f = fixture(t); f.start(); await f.prepare(); f.act({ type: 'spell', answer: 'wood' });
  const helper = createServer((_, response) => response.end(JSON.stringify({ code: 200, data: { user: { id: 1 } } })));
  const base = await listen(helper); let translationCalls = 0;
  const agent = createAgentServer(new URL(base), f.repositories, {
    translationGrader: async () => { translationCalls++; throw Error('translation should not run'); },
  });
  const url = await listen(agent);
  t.after(async () => { await new Promise<void>((resolve) => agent.close(() => resolve())); await new Promise<void>((resolve) => helper.close(() => resolve())); });
  const command: ClozeCommand = { ...f.context(), type: 'grade_cloze', answers: { u0: ['IN', 'wood'], u1: ['in', 'woods'] } };
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await fetch(`${url}/api/learning-agent/profile/study-session/grade-cloze`, {
      method: 'POST', headers: { access_token: 'test', 'content-type': 'application/json' }, body: JSON.stringify(command),
    });
    assert.equal(result.status, 200);
    const body = await result.text();
    assert.match(body, /event: done/);
    assert.match(body, /第2空应填 woods/);
  }
  assert.equal(translationCalls, 0);
  assert.deepEqual(f.session.clozeGrades.map((grade) => grade.correct), [false, true]);
  assert.equal(f.database.prepare('SELECT error_count FROM user_agent_word_learning WHERE topic_id = 1').get()?.error_count, 1);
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
