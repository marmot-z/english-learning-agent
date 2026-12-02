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
import { actionSchema, gradeCommandSchema } from '../src/modules/study/session.js';
import type { PreparedWord } from '../src/modules/words/content.js';
import { buildStudySummary } from '../src/modules/summary/builder.js';
import { createStudyAssessmentGenerator, createStudySuggestionsGenerator } from '../src/modules/summary/generator.js';
import { validateAssessmentContent, validateSuggestionsContent } from '../src/modules/summary/validators.js';
import type { AssessmentContent, AssessmentHistoryItem, StudyAssessmentGenerator, StudySuggestionsGenerator, StudySummary, SuggestionsContent, SummaryGrade, SummaryPart } from '../src/modules/summary/types.js';
import type { TranslationErrorSpan } from '../src/modules/study/translation.js';
import { buildSummaryModelInput } from '../src/modules/summary/generator.js';
import { createStudySummaryRepository } from '../src/modules/summary/repository.js';
import { createStudySessionRepository } from '../src/modules/study/repository.js';

const assessment: AssessmentContent = { score: 83, evaluation: '这次能主动改正翻译错误，继续留意动词形式会更稳。' };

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
      collocations: [{
        collocationId: 'u1', phrase: 'avoid doing', chinese: '避免做某事',
        exampleEn: 'I avoid driving at night.', exampleCn: '我避免夜间开车。',
      }],
      exercises: [{ collocationId: 'u1', chinese: '她避免喝咖啡。', referenceEn: 'She avoids drinking coffee.', hint: '注意动词形式' }],
    },
  };
}

function fixture(t: TestContext, wordCount = 1, audio = true) {
  const directory = mkdtempSync(join(tmpdir(), 'agent-summary-'));
  const filename = join(directory, 'study.sqlite');
  let repositories = openRepositories(filename);
  const database = new DatabaseSync(filename);
  repositories.profiles.selectBook(1, 77, '学习小结');
  const words = Array.from({ length: wordCount }, (_, index) => preparedWord(index + 11, audio));
  repositories.books.save({ bookId: 77, name: '词书77', introduction: '学习小结' }, { rationale: '路线', topicIds: words.map((word) => word.topicId) });
  const profile = repositories.profiles.find(1);
  assert.ok(profile);
  const preparing = repositories.sessions.start(1, profile);
  assert.ok(preparing);

  for (const word of words) {
    repositories.words.saveWordDetails(1, profile, word.details);
    repositories.words.saveWordAi(1, profile, word.topicId, word.aiContent);
  }

  let session = repositories.sessions.ready(1, profile, preparing.id, words);
  const command = (value: object) => ({
    sessionId: session.id, expectedRevision: session.revision, bookRevision: 1, actionId: randomUUID(), ...value,
  });
  const act = (value: object) => {
    session = repositories.sessions.action(1, actionSchema.parse(command(value)));
  };
  const grade = (value: SummaryGrade = 'perfect', answer = 'She avoids drinking coffee.', errorSpans?: TranslationErrorSpan[]) => {
    const input = gradeCommandSchema.parse(command({ answers: { u1: answer } }));
    const begun = repositories.sessions.beginGrade(1, input);
    session = repositories.sessions.finishGrade(1, input, begun.session.revision, {
      results: [{
        collocationId: 'u1', grade: value, feedback: value === 'perfect' ? '意思准确。' : '检查一般现在时的动词形式。',
        suggestedEn: 'She avoids drinking coffee.',
        errorSpans,
      }],
    });
  };
  const toSpelling = () => {
    act({ type: 'next' });
    act({ type: 'next' });
  };
  const completeCurrent = () => {
    const word = session.words[session.currentIndex];
    assert.ok(word);
    toSpelling();
    act(audio ? { type: 'spell', answer: 'avoid' } : { type: 'skip', reason: 'missing_resource' });
    grade();
    act({ type: 'next' });
    act(audio ? { type: 'listen', topicId: word.topicId } : { type: 'skip', reason: 'missing_resource' });
  };
  t.after(() => {
    database.close();
    repositories.close();
    rmSync(directory, { recursive: true, force: true });
  });

  return {
    filename, database, command, act, grade, toSpelling, completeCurrent,
    get repositories() { return repositories; },
    get session() { return session; },
    summary() { return repositories.summaries.get(1, session.id); },
    restart() {
      repositories.close();
      repositories = openRepositories(filename);
      const restored = repositories.sessions.current(1, 77);
      assert.ok(restored);
      session = restored;
    },
  };
}

function suggestions(summary: StudySummary): SuggestionsContent {
  const failures = summary.evidence.filter((item) => item.kind === 'translation' &&
    (item.grade === 'pattern_only' || item.grade === 'incorrect'));
  const examples = new Map<string, { evidenceId: string; correctedEn: string }>();

  for (const item of failures) {
    examples.set(item.questionId, { evidenceId: item.id, correctedEn: item.expectedAnswer });
  }

  return {
    spellingSuggestions: summary.words.filter((word) => (word.spelling.errors ?? 0) >= 2)
      .map((word) => ({ topicId: word.topicId, advice: '把 avoid 拆成 a + void，先记住 void 的字母顺序。' })),
    translationGroups: failures.length ? [{
      errorType: '动词形式', rule: '一般现在时中，主语为第三人称单数时检查动词词尾。',
      priority: { level: 'basic', frequency: 'common' },
      evidenceIds: failures.map((item) => item.id), examples: [...examples.values()],
    }] : [],
  };
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => { resolve = done; });

  return { promise, resolve };
}

async function eventually(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) {
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  assert.ok(predicate(), 'condition did not settle');
}

async function listen(server: Server): Promise<URL> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  return new URL(`http://127.0.0.1:${address.port}/`);
}

async function httpFixture(
  t: TestContext, f: ReturnType<typeof fixture>, assessmentGenerator: StudyAssessmentGenerator,
  suggestionsGenerator: StudySuggestionsGenerator, timeoutMs = 10_000,
) {
  const helper = createServer((request, response) => response.end(JSON.stringify({
    code: 200, data: { user: { id: request.headers.access_token === 'other' ? 2 : 1 } },
  })));
  const helperUrl = await listen(helper);
  const agent = createAgentServer(helperUrl, f.repositories, {
    assessmentGenerator, suggestionsGenerator, summaryTimeoutMs: timeoutMs, heartbeatMs: 10,
  });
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
    generate: (part?: SummaryPart, signal?: AbortSignal) => fetch(new URL(`${path}/generate`, url), {
      method: 'POST', headers: { access_token: 'test', 'Content-Type': 'application/json' },
      body: JSON.stringify(part ? { part } : {}), signal,
    }),
  };
}

function completeWithErrors(f: ReturnType<typeof fixture>): void {
  f.toSpelling();
  f.act({ type: 'spell', answer: 'aviod' });
  f.act({ type: 'hint' });
  f.act({ type: 'spell', answer: 'avioid' });
  f.act({ type: 'spell', answer: 'avoid' });
  f.grade('incorrect', 'She avoid coffee.');
  f.act({ type: 'hint', collocationId: 'u1' });
  f.grade('pattern_only', 'She avoid tea.');
  f.grade('acceptable', 'She avoids coffee.');
  f.grade();
  f.act({ type: 'next' });
  f.act({ type: 'listen', topicId: 99 });
  f.act({ type: 'listen', topicId: 11 });
}

test('constructing repositories preserves live work; reopening the application recovers interrupted work', (t) => {
  const completed = fixture(t);
  completed.completeCurrent();
  completed.repositories.summaries.begin(1, completed.session.id, 'assessment');
  const summaries = createStudySummaryRepository(completed.database);
  assert.equal(summaries.get(1, completed.session.id).assessment.status, 'generating');
  completed.restart();
  assert.equal(completed.summary().assessment.status, 'failed');

  const learning = fixture(t);
  learning.toSpelling();
  learning.act({ type: 'spell', answer: 'avoid' });
  const command = gradeCommandSchema.parse(learning.command({ answers: { u1: 'She avoids coffee.' } }));
  learning.repositories.sessions.beginGrade(1, command);
  const sessions = createStudySessionRepository(learning.database, { assertBook: learning.repositories.profiles.assertBook });
  assert.equal(sessions.current(1, 77)?.grading, true);
  learning.restart();
  assert.equal(learning.session.grading, false);
});

test('grading annotations survive receipts, retries, summary persistence and per-cause selection', (t) => {
  const f = fixture(t);
  f.toSpelling();
  f.act({ type: 'spell', answer: 'avoid' });
  const answer = ' She avoid coffee.';
  const spans = [{ start: 5, end: 10, text: 'avoid' }, { start: 17, end: 17, text: '' }];
  f.grade('incorrect', answer, [...spans, { start: 0, end: 2, text: 'bad' }]);
  assert.deepEqual(f.session.grades[0]?.errorSpans, spans);
  f.restart();
  assert.deepEqual(f.session.grades[0]?.errorSpans, spans);
  f.grade('perfect', 'She avoids coffee.');
  f.act({ type: 'next' });
  f.act({ type: 'listen', topicId: 11 });
  const summary = f.summary();
  const evidence = summary.evidence.find((item) => item.answer === answer);
  assert.ok(evidence);
  assert.deepEqual(evidence.errorSpans, spans);
  assert.deepEqual(summary.words[0]?.translations[0]?.attempts[0]?.errorSpans, spans);
  assert.deepEqual(buildSummaryModelInput(summary).translationErrors[0]?.errorSpans, spans);
  const content = suggestions(summary);
  const example = content.translationGroups[0]?.examples[0];
  assert.ok(example);
  example.errorSpanIndices = [1, 0, 1, 99];
  assert.deepEqual(validateSuggestionsContent(content, summary).translationGroups[0]?.examples[0]?.errorSpanIndices, [0, 1]);
  const started = f.repositories.summaries.begin(1, f.session.id, 'suggestions');
  f.repositories.summaries.finishSuggestions(f.session.id, started.attemptId, content);
  f.restart();
  assert.deepEqual(f.summary().suggestions.translationGroups[0]?.examples[0]?.errorSpanIndices, [0, 1]);
  assert.deepEqual(f.summary().evidence.find((item) => item.id === evidence.id)?.errorSpans, spans);
});

test('completion freezes all words, zero error counts, meanings and collocations before either AI request', (t) => {
  const f = fixture(t, 2);
  f.completeCurrent();
  assert.equal(f.database.prepare('SELECT count(*) AS count FROM user_agent_learning_record').get()?.count, 0);
  f.completeCurrent();
  const summary = f.summary();
  assert.equal(summary.incompleteRecords, false);
  assert.deepEqual(summary.newTopicIds, [11, 12]);
  assert.deepEqual(summary.reviewTopicIds, []);
  assert.deepEqual(summary.metrics, { spellingErrors: 0, listeningErrors: 0, translationErrors: 0, skippedStages: 0 });
  assert.deepEqual(summary.assessment, { status: 'idle', score: null, evaluation: null, error: null });

  for (const word of summary.words) {
    assert.equal(word.spelling.errors, 0);
    assert.equal(word.listening.errors, 0);
    assert.deepEqual(word.translationStats, { attempts: 1, errors: 0 });
    assert.deepEqual(word.meanings, ['避免']);
    assert.deepEqual(word.collocations, [{ collocationId: 'u1', phrase: 'avoid doing', chinese: '避免做某事' }]);
    assert.equal(word.translations[0]?.hint, '注意动词形式');
  }

  f.database.prepare('DELETE FROM user_agent_study_action').run();
  f.database.prepare('UPDATE user_agent_word_learning SET error_count = 999, last_ai_content = NULL').run();
  assert.deepEqual(f.summary(), summary);
  f.restart();
  assert.deepEqual(f.summary(), summary);
});

test('spelling, listening and all failed translation submissions count independently of later correction', (t) => {
  const f = fixture(t, 2);
  completeWithErrors(f);
  f.toSpelling();
  f.act({ type: 'spell', answer: 'aviod' });
  f.act({ type: 'spell', answer: 'avoid' });
  f.grade('acceptable');
  f.act({ type: 'next' });
  f.act({ type: 'listen', topicId: 12 });
  const summary = f.summary();
  assert.deepEqual(summary.metrics, { spellingErrors: 3, listeningErrors: 1, translationErrors: 2, skippedStages: 0 });
  assert.deepEqual(summary.words.map((word) => word.translationStats), [{ attempts: 4, errors: 2 }, { attempts: 1, errors: 0 }]);
  assert.equal(summary.words[0]?.spelling.hintUsed, true);
  assert.equal(summary.words[0]?.translations[0]?.hintUsed, true);
  const content = suggestions(summary);
  assert.deepEqual(content.spellingSuggestions.map((item) => item.topicId), [11]);
  assert.equal(content.translationGroups[0]?.evidenceIds.length, 2);
  assert.equal(content.translationGroups[0]?.examples.length, 1);
  assert.deepEqual(validateSuggestionsContent(content, summary), content);
});

test('final skip and its record are atomic; replay does not duplicate records or learning count', (t) => {
  const f = fixture(t, 1, false);
  f.toSpelling();
  f.act({ type: 'skip', reason: 'missing_resource' });
  f.grade();
  f.act({ type: 'next' });
  const input = actionSchema.parse(f.command({ type: 'skip', reason: 'missing_resource' }));
  f.database.exec(`CREATE TRIGGER reject_learning_record BEFORE INSERT ON user_agent_learning_record
    BEGIN SELECT RAISE(ABORT, 'record write failed'); END;`);
  assert.throws(() => f.repositories.sessions.action(1, input), /record write failed/);
  assert.equal(f.repositories.sessions.current(1, 77)?.stage, 'listening');
  assert.equal(f.repositories.words.learnedCount(1, 77), 0);
  assert.equal(f.database.prepare('SELECT count(*) AS count FROM user_agent_study_action WHERE action_id = ?').get(input.actionId)?.count, 0);
  f.database.exec('DROP TRIGGER reject_learning_record');
  const completed = f.repositories.sessions.action(1, input);
  assert.equal(completed.status, 'completed');
  assert.deepEqual(f.repositories.sessions.action(1, input), completed);
  assert.equal(f.repositories.words.learnedCount(1, 77), 1);
  assert.equal(f.database.prepare('SELECT count(*) AS count FROM user_agent_learning_record').get()?.count, 1);
  const summary = f.repositories.summaries.get(1, completed.id);
  assert.equal(summary.metrics.skippedStages, 2);
  assert.equal(summary.words[0]?.spelling.skipped, true);
  assert.equal(summary.words[0]?.listening.skipped, true);
});

test('record builder de-duplicates action IDs and preserves unknown counts for corrupt input', (t) => {
  const f = fixture(t);
  f.completeCurrent();
  const actions = f.database.prepare("SELECT action_id, request_json, result_json FROM user_agent_study_action WHERE status = 'complete'")
    .all().map((row) => ({ actionId: String(row.action_id), requestJson: row.request_json, resultJson: row.result_json }));
  const original = f.summary();
  assert.deepEqual(buildStudySummary(f.session, original.completedAt, [...actions, ...actions]).metrics, original.metrics);
  const damaged = buildStudySummary(f.session, original.completedAt, [
    ...actions, { actionId: randomUUID(), requestJson: '{}', resultJson: '{}' },
  ]);
  assert.equal(damaged.incompleteRecords, true);
  assert.equal(damaged.metrics.spellingErrors, null);
});

test('suggestions enforce the spelling threshold, valid references and per-type/per-question de-duplication', (t) => {
  const f = fixture(t, 2);
  completeWithErrors(f);
  f.toSpelling();
  f.act({ type: 'spell', answer: 'aviod' });
  f.act({ type: 'spell', answer: 'avioid' });
  f.act({ type: 'spell', answer: 'avoiid' });
  f.act({ type: 'spell', answer: 'avoid' });
  f.grade('incorrect', 'She avoid milk.');
  f.act({ type: 'next' });
  f.act({ type: 'listen', topicId: 12 });
  const summary = f.summary();
  const valid = suggestions(summary);
  const group = valid.translationGroups[0];
  const spelling = valid.spellingSuggestions[0];
  const acceptable = summary.evidence.find((item) => item.grade === 'acceptable');
  assert.ok(group && spelling && acceptable);
  assert.equal(group.examples.length, 2);
  assert.equal(group.evidenceIds.length, 3);
  const sorted = validateSuggestionsContent(valid, summary);
  assert.deepEqual(sorted.spellingSuggestions.map((item) => item.topicId), [12, 11]);
  assert.deepEqual(sorted.translationGroups, valid.translationGroups);
  const tied = {
    ...summary,
    words: summary.words.map((word) => ({ ...word, spelling: { ...word.spelling, errors: 2 } })),
  };
  assert.deepEqual(validateSuggestionsContent({
    ...valid, spellingSuggestions: [...valid.spellingSuggestions].reverse(),
  }, tied).spellingSuggestions.map((item) => item.topicId), [11, 12]);
  assert.throws(() => validateSuggestionsContent({ ...valid, spellingSuggestions: [] }, summary));
  assert.throws(() => validateSuggestionsContent({ ...valid, spellingSuggestions: [spelling, spelling] }, summary));
  assert.throws(() => validateSuggestionsContent({ ...valid, spellingSuggestions: [{ ...spelling, topicId: 999 }] }, summary));
  assert.throws(() => validateSuggestionsContent({ ...valid, translationGroups: [] }, summary));
  assert.throws(() => validateSuggestionsContent({ ...valid, translationGroups: [group, group] }, summary));
  assert.throws(() => validateSuggestionsContent({
    ...valid, translationGroups: [group, { ...group, errorType: ' 动词 形式 ' }],
  }, summary));
  assert.throws(() => validateSuggestionsContent({ ...valid, translationGroups: [{ ...group, evidenceIds: ['invented'] }] }, summary));
  assert.throws(() => validateSuggestionsContent({
    ...valid, translationGroups: [{ ...group, evidenceIds: [...group.evidenceIds, acceptable.id] }],
  }, summary));
  const selectedExample = group.examples[0];
  assert.ok(selectedExample);
  assert.doesNotThrow(() => validateSuggestionsContent({
    ...valid, translationGroups: [{ ...group, evidenceIds: [selectedExample.evidenceId], examples: [selectedExample] }],
  }, summary));
  assert.throws(() => validateSuggestionsContent({
    ...valid, translationGroups: [{ ...group, examples: group.examples.slice(0, 1) }],
  }, summary));
  assert.throws(() => validateSuggestionsContent({
    ...valid, translationGroups: [{
      ...group, examples: group.evidenceIds.map((evidenceId) => ({ evidenceId, correctedEn: 'She avoids coffee.' })),
    }],
  }, summary));
});

test('translation suggestions prioritize basic and common knowledge, cap at five, and persist the selected subset', (t) => {
  const f = fixture(t, 2);
  completeWithErrors(f);
  f.toSpelling();
  f.act({ type: 'spell', answer: 'avoid' });
  f.grade('incorrect', 'She avoid milk.');
  f.act({ type: 'next' });
  f.act({ type: 'listen', topicId: 12 });
  const summary = f.summary();
  const content = suggestions(summary);
  const template = content.translationGroups[0];
  const example = template?.examples[0];
  assert.ok(template && example);
  type Priority = NonNullable<SuggestionsContent['translationGroups'][number]['priority']>;
  const group = (errorType: string, priority: Priority, multipleQuestions = false) => ({
    ...template, errorType, priority,
    evidenceIds: multipleQuestions ? template.evidenceIds : [example.evidenceId],
    examples: multipleQuestions ? template.examples : [example],
  });
  content.translationGroups = [
    group('高级常用', { level: 'advanced', frequency: 'common' }),
    group('基础少见', { level: 'basic', frequency: 'rare' }),
    group('中阶常用', { level: 'intermediate', frequency: 'common' }),
    group('基础常用单题', { level: 'basic', frequency: 'common' }),
    group('基础偶尔', { level: 'basic', frequency: 'occasional' }),
    group('基础常用多题', { level: 'basic', frequency: 'common' }, true),
    group('基础常用同级', { level: 'basic', frequency: 'common' }, true),
  ];
  const expected = ['基础常用多题', '基础常用同级', '基础常用单题', '基础偶尔', '基础少见'];
  const selected = validateSuggestionsContent(content, summary);
  assert.deepEqual(selected.translationGroups.map((item) => item.errorType), expected);
  assert.equal(content.translationGroups.length, 7);
  const started = f.repositories.summaries.begin(1, f.session.id, 'suggestions');
  f.repositories.summaries.finishSuggestions(f.session.id, started.attemptId, content);
  f.restart();
  assert.deepEqual(f.summary().suggestions.translationGroups.map((item) => item.errorType), expected);
  assert.deepEqual(f.summary().metrics, summary.metrics);
  assert.deepEqual(f.summary().evidence, summary.evidence);
  const missingPriority = { ...content, translationGroups: [{ ...template, priority: undefined }] };
  assert.throws(() => validateSuggestionsContent(missingPriority, summary, { requirePriority: true }), /复习优先级/);
  assert.doesNotThrow(() => validateSuggestionsContent(missingPriority, summary));
  assert.throws(() => validateSuggestionsContent({
    ...content, translationGroups: [{ ...template, priority: { level: 'unknown', frequency: 'common' } }],
  }, summary));
});

test('old saved reports with more than five groups remain readable without rewriting their content', (t) => {
  const f = fixture(t);
  completeWithErrors(f);
  const summary = f.summary();
  const content = suggestions(summary);
  const template = content.translationGroups[0];
  assert.ok(template);
  content.translationGroups = Array.from({ length: 7 }, (_item, index) => ({ ...template, priority: undefined, errorType: `旧分类${index}` }));
  summary.suggestions = { ...content, status: 'ready', error: null };
  f.database.prepare("UPDATE user_agent_learning_record SET summary_content = ?, suggestions_status = 'ready' WHERE session_id = ?")
    .run(JSON.stringify(summary), f.session.id);
  f.restart();
  assert.deepEqual(f.summary().suggestions.translationGroups.map((item) => item.errorType), ['旧分类0', '旧分类1', '旧分类2', '旧分类3', '旧分类4']);
  assert.equal(f.database.prepare("SELECT json_array_length(summary_content, '$.suggestions.translationGroups') AS count FROM user_agent_learning_record")
    .get()?.count, 7);
});

test('assessment validates the AI score/evaluation pair without substituting a deterministic score', () => {
  assert.deepEqual(validateAssessmentContent(assessment), assessment);

  for (const score of [-1, 101, 12.5, NaN, Infinity, null, '80']) {
    assert.throws(() => validateAssessmentContent({ ...assessment, score }));
  }

  assert.throws(() => validateAssessmentContent({ score: 80, evaluation: '' }));
  assert.throws(() => validateAssessmentContent({ score: 80, evaluation: '好'.repeat(121) }));
  assert.throws(() => validateAssessmentContent({ score: 80 }));
});

test('ready assessment survives restart; a stale suggestions attempt cannot overwrite its successful retry', (t) => {
  const f = fixture(t);
  f.completeCurrent();
  const evaluation = f.repositories.summaries.begin(1, f.session.id, 'assessment');
  f.repositories.summaries.finishAssessment(f.session.id, evaluation.attemptId, assessment);
  const old = f.repositories.summaries.begin(1, f.session.id, 'suggestions');
  f.restart();
  assert.equal(f.summary().assessment.status, 'ready');
  assert.equal(f.summary().assessment.score, 83);
  assert.equal(f.summary().assessment.evaluation, assessment.evaluation);
  assert.equal(f.summary().suggestions.status, 'failed');
  const retry = f.repositories.summaries.begin(1, f.session.id, 'suggestions');
  assert.throws(() => f.repositories.summaries.finishSuggestions(f.session.id, old.attemptId, suggestions(f.summary())));
  f.repositories.summaries.finishSuggestions(f.session.id, retry.attemptId, suggestions(f.summary()));
  f.repositories.summaries.fail(f.session.id, 'suggestions', old.attemptId, 'stale failure');
  assert.equal(f.summary().suggestions.status, 'ready');
  assert.equal(f.summary().assessment.score, 83);
});

test('HTTP always makes two independent requests, even for a correct session, and shares work across disconnected viewers', async (t) => {
  const f = fixture(t);
  f.completeCurrent();
  let assessments = 0;
  let recommendations = 0;
  const result = deferred<unknown>();
  const http = await httpFixture(t, f, async () => {
    assessments++;

    return result.promise;
  }, async () => {
    recommendations++;

    return suggestions(f.summary());
  });
  const abort = new AbortController();
  const first = await http.generate(undefined, abort.signal);
  const firstReading = first.text().catch(() => 'disconnected');
  const second = await http.generate();
  const secondReading = second.text();
  abort.abort();
  await eventually(() => recommendations === 1 && assessments === 1);
  result.resolve(assessment);
  const text = await secondReading;
  assert.match(text, /event: done/);
  assert.match(text, /"score":83/);
  await firstReading;
  assert.equal(assessments, 1);
  assert.equal(recommendations, 1);
  assert.match(await (await http.generate()).text(), /event: done/);
  assert.equal(assessments, 1);
  assert.equal(recommendations, 1);
  assert.equal((await http.get('other')).status, 404);
});

test('HTTP publishes each part without closing early, in either model completion order', async (t) => {
  for (const firstPart of ['assessment', 'suggestions'] as const) {
    await t.test(firstPart, async (child) => {
      const f = fixture(child);
      f.completeCurrent();
      const evaluation = deferred<unknown>();
      const recommendation = deferred<unknown>();
      const http = await httpFixture(child, f, async () => evaluation.promise, async () => recommendation.promise);
      const response = await http.generate();
      let ended = false;
      const reading = response.text().then((text) => {
        ended = true;

        return text;
      });
      const secondPart = firstPart === 'assessment' ? 'suggestions' : 'assessment';

      if (firstPart === 'assessment') {
        evaluation.resolve(assessment);
      } else {
        recommendation.resolve(suggestions(f.summary()));
      }

      await eventually(() => f.summary()[firstPart].status === 'ready');
      assert.equal(f.summary()[secondPart].status, 'generating');
      assert.equal(ended, false);

      if (secondPart === 'assessment') {
        evaluation.resolve(assessment);
      } else {
        recommendation.resolve(suggestions(f.summary()));
      }

      const text = await reading;
      assert.equal(f.summary().assessment.status, 'ready');
      assert.equal(f.summary().suggestions.status, 'ready');
      assert.ok(text.indexOf('event: progress') < text.indexOf('event: done'));
      assert.equal((text.match(/event: done/g) ?? []).length, 1);
    });
  }
});

test('HTTP preserves successful suggestions after assessment fails and retries only an explicitly chosen failed part', async (t) => {
  const f = fixture(t);
  f.completeCurrent();
  let assessments = 0;
  let recommendations = 0;
  const recommendation = deferred<unknown>();
  const http = await httpFixture(t, f, async () => {
    assessments++;

    return assessments === 1 ? { score: 83 } : assessment;
  }, async () => {
    recommendations++;

    return recommendation.promise;
  });
  const response = await http.generate();
  const reading = response.text();
  await eventually(() => f.summary().assessment.status === 'failed');
  assert.equal(f.summary().assessment.score, null);
  assert.equal(f.summary().assessment.evaluation, null);
  assert.equal(f.summary().suggestions.status, 'generating');
  recommendation.resolve(suggestions(f.summary()));
  assert.match(await reading, /event: done/);
  assert.equal(f.summary().suggestions.status, 'ready');
  await http.get();
  await (await http.generate()).text();
  assert.equal(assessments, 1);
  assert.equal(recommendations, 1);
  assert.match(await (await http.generate('assessment')).text(), /event: done/);
  assert.equal(assessments, 2);
  assert.equal(recommendations, 1);
  assert.equal(f.summary().assessment.score, 83);
});

test('HTTP timeout preserves assessment and ignores an abort-ignoring model result after a successful retry', async (t) => {
  const f = fixture(t);
  f.completeCurrent();
  let calls = 0;
  const late = deferred<unknown>();
  const http = await httpFixture(t, f, async () => assessment, async () => {
    calls++;

    return calls === 1 ? late.promise : suggestions(f.summary());
  }, 40);
  assert.match(await (await http.generate()).text(), /event: done/);
  assert.equal(f.summary().assessment.status, 'ready');
  assert.equal(f.summary().suggestions.status, 'failed');
  assert.match(f.summary().suggestions.error ?? '', /超时/);
  await (await http.generate('suggestions')).text();
  late.resolve({ spellingSuggestions: [{ topicId: 999, advice: 'stale' }], translationGroups: [] });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(f.summary().suggestions.status, 'ready');
  assert.equal(f.summary().suggestions.error, null);
  assert.equal(f.summary().assessment.score, 83);
});

test('server close settles both running parts even when the models ignore abort', async (t) => {
  const f = fixture(t);
  f.completeCurrent();
  const http = await httpFixture(t, f, async () => new Promise(() => {}), async () => new Promise(() => {}));
  const response = await http.generate();
  const reading = response.text();
  await new Promise<void>((resolve) => http.agent.close(() => resolve()));
  assert.match(await reading, /503/);
  assert.equal(f.summary().assessment.status, 'failed');
  assert.equal(f.summary().suggestions.status, 'failed');
});

test('history uses completion order across books, excludes current/future/unassessed records, and paginates without duplicates', (t) => {
  const f = fixture(t);
  f.completeCurrent();
  const seed = (completedAt: string, bookId = 77, userId = 1, evaluated = true) => {
    const session = { ...f.session, id: randomUUID(), bookId, userId };
    f.repositories.summaries.recordCompleted(session, completedAt);

    if (evaluated) {
      const begun = f.repositories.summaries.begin(userId, session.id, 'assessment');
      f.repositories.summaries.finishAssessment(session.id, begun.attemptId, assessment);
    }

    return session.id;
  };
  const oldest = seed('2020-01-01T01:00:00.000Z');
  const third = seed('2020-01-02T01:00:00.000Z', 88);
  const second = seed('2020-01-03T01:00:00.000Z');
  const first = seed('2020-01-04T01:00:00.000Z', 99);
  seed('2020-01-05T01:00:00.000Z', 77, 1, false);
  seed('2020-01-06T01:00:00.000Z', 77, 2);
  seed('2099-01-01T01:00:00.000Z');
  const recent = f.repositories.summaries.recentAssessments(1, f.session.id);
  assert.deepEqual(recent.map((item) => item.sessionId), [first, second, third]);
  assert.ok(recent.every((item) => item.score === 83 && item.evaluation === assessment.evaluation));
  assert.ok(!recent.some((item) => item.sessionId === oldest));
  assert.throws(() => f.repositories.summaries.get(2, f.session.id));

  for (let index = 0; index < 22; index++) {
    seed('2021-01-01T01:00:00.000Z', 77, 1, false);
  }

  const page = f.repositories.summaries.list(1, 77, null);
  assert.equal(page.items.length, 20);
  assert.ok(page.nextCursor);
  const next = f.repositories.summaries.list(1, 77, page.nextCursor);
  assert.equal(next.nextCursor, null);
  assert.equal(new Set([...page.items, ...next.items].map((item) => item.sessionId)).size, page.items.length + next.items.length);
  assert.ok([...page.items, ...next.items].every((item) => item.bookId === 77));
  assert.equal(f.repositories.summaries.list(2, 77, null).items.length, 1);
  assert.throws(() => f.repositories.summaries.list(1, 77, 'bad-cursor'));
});

test('both model requests include all words and failed translations with prompts; only assessment receives saved history', async (t) => {
  const f = fixture(t, 2);
  completeWithErrors(f);
  f.completeCurrent();
  const summary = f.summary();
  const captured: { messages: { role: string; content: string }[]; stream: boolean }[] = [];
  const outputs: unknown[] = [assessment, suggestions(summary)];
  const model = createServer(async (request, response) => {
    const chunks: Buffer[] = [];

    for await (const chunk of request) {
      chunks.push(Buffer.from(chunk));
    }

    captured.push(JSON.parse(Buffer.concat(chunks).toString()));
    const output = outputs[captured.length - 1];
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify(output) }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  const url = await listen(model);
  t.after(async () => {
    model.closeAllConnections();
    await new Promise<void>((resolve) => model.close(() => resolve()));
  });
  const config = { baseURL: url.href, apiKey: 'fixture', model: 'fixture' };
  const history: AssessmentHistoryItem[] = [{
    sessionId: randomUUID(), bookId: 88, completedAt: '2020-01-01T00:00:00.000Z', totalWords: 1,
    score: 70, evaluation: '上次需要留意动词形式。',
  }];
  const evaluation = await createStudyAssessmentGenerator(config)(summary, history, new AbortController().signal);
  const recommendation = await createStudySuggestionsGenerator(config)(summary, new AbortController().signal);
  assert.deepEqual(validateAssessmentContent(evaluation), assessment);
  assert.deepEqual(validateSuggestionsContent(recommendation, summary), suggestions(summary));
  assert.equal(captured.length, 2);

  for (const request of captured) {
    assert.equal(request.stream, true);
    assert.equal(request.messages[0]?.role, 'system');
    const input = JSON.parse(request.messages[1]?.content ?? '{}');
    assert.equal(input.words.length, 2);
    const zeroErrorWord = input.words.find((word: { topicId: number }) => word.topicId === 12);
    assert.ok(zeroErrorWord);
    assert.equal(zeroErrorWord.spellingErrors, 0);
    assert.equal(zeroErrorWord.translationErrors, 0);
    assert.equal(zeroErrorWord.listeningErrors, 0);
    assert.deepEqual(input.translationErrors.map((item: { grade: string }) => item.grade), ['incorrect', 'pattern_only']);
    assert.equal(input.translationErrors.length, 2);
    assert.deepEqual(input.translationErrors.map((item: { answer: string }) => item.answer), ['She avoid coffee.', 'She avoid tea.']);
    const correctedWord = input.words.find((word: { topicId: number }) => word.topicId === 11);
    assert.equal(correctedWord.translationResults[0].firstGrade, 'incorrect');
    assert.equal(correctedWord.translationResults[0].finalGrade, 'perfect');
    const payload = JSON.stringify(input);
    assert.match(payload, /She avoid coffee/);
    assert.match(payload, /She avoid tea/);
    assert.match(payload, /注意动词形式/);
    assert.match(payload, /检查一般现在时的动词形式/);
    assert.match(payload, /She avoids drinking coffee/);
    assert.ok(input.words.some((word: { topicId: number }) => word.topicId === 12));
  }

  const assessmentInput = captured[0]?.messages[1]?.content ?? '';
  const suggestionsInput = captured[1]?.messages[1]?.content ?? '';
  assert.match(assessmentInput, /上次需要留意动词形式/);
  assert.doesNotMatch(suggestionsInput, /上次需要留意动词形式/);
  const instructions = captured[1]?.messages[0]?.content ?? '';
  assert.match(instructions, /最多5个/);
  assert.match(instructions, /不要求覆盖全部错误/);
  assert.match(instructions, /基础程度.*日常使用频率/);
  assert.match(instructions, /priority/);
  assert.doesNotMatch(instructions, /每条错误证据至少属于一组/);
});

test('a request still authenticating when the server closes never starts either model afterward', async (t) => {
  const f = fixture(t);
  f.completeCurrent();
  const authenticating = deferred<void>();
  const releaseAuthentication = deferred<void>();
  let calls = 0;
  const helper = createServer(async (_request, response) => {
    authenticating.resolve(undefined);
    await releaseAuthentication.promise;
    response.end(JSON.stringify({ code: 200, data: { user: { id: 1 } } }));
  });
  const helperUrl = await listen(helper);
  const agent = createAgentServer(helperUrl, f.repositories, {
    assessmentGenerator: async () => {
      calls++;

      return assessment;
    },
    suggestionsGenerator: async () => {
      calls++;

      return suggestions(f.summary());
    },
  });
  const url = await listen(agent);
  t.after(async () => {
    for (const server of [agent, helper]) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  const request = fetch(new URL(`api/learning-agent/profile/study-summaries/${f.session.id}/generate`, url), {
    method: 'POST', headers: { access_token: 'test', 'Content-Type': 'application/json' }, body: '{}',
  });
  await authenticating.promise;
  const closed = new Promise<void>((resolve) => agent.close(() => resolve()));
  releaseAuthentication.resolve(undefined);
  const response = await request;
  assert.equal(response.status, 503);
  await response.text();
  await closed;
  assert.equal(calls, 0);
  assert.equal(f.summary().assessment.status, 'idle');
  assert.equal(f.summary().suggestions.status, 'idle');
});
