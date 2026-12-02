import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseRouteOutline, parseTopicIds, validateRoute } from '../src/modules/learning-route/output.js';

test('outline validates ordered categories and limits summaries by Unicode code points', () => {
  const category = { name: '基础', description: '核心表达', orderingRule: '由简到难' };
  const result = parseRouteOutline({ rationale: '😀'.repeat(101), categories: [category] });
  assert.deepEqual(result.categories, [category]);
  assert.equal([...result.rationale].length, 100);
  assert.ok(result.rationale.endsWith('…'));
  assert.equal(parseRouteOutline({ rationale: '学'.repeat(100), categories: [category] }).rationale.length, 100);

  for (const value of [
    { rationale: '', categories: [category] },
    { rationale: '路线', categories: [] },
    { rationale: '路线', categories: [{ ...category, orderingRule: '' }] },
    { rationale: '路线', categories: [{ ...category, name: '' }] },
  ]) {
    assert.throws(() => parseRouteOutline(value));
  }
});

test('category parsing permits empty selections and repeats but rejects invalid or foreign IDs', () => {
  assert.deepEqual(parseTopicIds({ topicIds: [] }, new Set([1, 2])), []);
  assert.deepEqual(parseTopicIds({ topicIds: [1, 1] }, new Set([1, 2])), [1, 1]);

  for (const topicIds of [[3], ['1'], [1.5], [0], [-1]]) {
    assert.throws(() => parseTopicIds({ topicIds }, new Set([1, 2])));
  }
});

test('route validation requires a nonempty rationale and exactly the full set of IDs', () => {
  assert.deepEqual(validateRoute({ rationale: ' 理由 ', topicIds: [3, 1, 2] }, [1, 2, 3]), { rationale: '理由', topicIds: [3, 1, 2] });

  for (const value of [
    { rationale: '', topicIds: [1, 2, 3] },
    { rationale: '理由', topicIds: [1, 2] },
    { rationale: '理由', topicIds: [1, 1, 3] },
    { rationale: '理由', topicIds: [1, 2, 4] },
    { rationale: '理由', topicIds: [1, 2, 3, 4] },
    { rationale: '理由', topicIds: ['1', 2, 3] },
    { rationale: '理由', topicIds: [1.5, 2, 3] },
  ]) {
    assert.throws(() => validateRoute(value, [1, 2, 3]));
  }
});
