import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeTranslationErrorSpans, translationGradeSchema } from '../src/modules/study/translation.js';

test('translation error spans use the original whitespace and UTF-16 positions, including missing words', () => {
  const answer = ' 😀 She go home.';
  const span = { start: 8, end: 10, text: 'go' };
  const missing = { start: answer.length, end: answer.length, text: '' };
  assert.deepEqual(normalizeTranslationErrorSpans(answer, [missing, span]), [span, missing]);
  assert.deepEqual(normalizeTranslationErrorSpans(answer, [{ start: 2, end: 3, text: answer.slice(2, 3) }]), []);
});

test('invalid, overlapping and duplicate annotations never cause incorrect underlines', () => {
  const answer = 'She go home.';
  const valid = { start: 4, end: 6, text: 'go' };
  assert.deepEqual(normalizeTranslationErrorSpans(answer, [
    valid, valid, { start: 4, end: 11, text: 'go home' },
    { start: 7, end: 11, text: 'wrong' }, { start: 8, end: 99, text: '' },
  ]), [valid]);
  for (const value of [undefined, null, {}, [{ start: -1, end: 0, text: '' }], Array(33).fill(valid)]) {
    assert.deepEqual(normalizeTranslationErrorSpans(answer, value), []);
  }
});

test('legacy grades remain readable and malformed annotations do not discard valid feedback', () => {
  const grade = { collocationId: 'u1', grade: 'incorrect', feedback: '动词形式有误。', suggestedEn: 'She goes home.' };
  assert.equal(translationGradeSchema.safeParse(grade).success, true);
  const parsed = translationGradeSchema.parse({ ...grade, errorSpans: 'invalid' });
  assert.equal(parsed.feedback, grade.feedback);
  assert.deepEqual(parsed.errorSpans, []);
});
