import { RequestError } from '../../shared/request-error.js';
import { assessmentContentSchema, suggestionsContentSchema, MAX_TRANSLATION_SUGGESTIONS } from './schemas.js';
import type { AssessmentContent, SuggestionsContent, StudySummary, SummaryGrade, SummaryEvidence } from './types.js';

export function isTranslationError(grade: SummaryGrade | null): boolean {
  return grade === 'pattern_only' || grade === 'incorrect';
}

export function validateAssessmentContent(output: unknown): AssessmentContent {
  const parsed = assessmentContentSchema.safeParse(output);

  if (!parsed.success) {
    throw new RequestError(502, 'AI 学习评价格式无效，请重试');
  }

  return parsed.data;
}

function prioritizeTranslationGroups(
  groups: SuggestionsContent['translationGroups'],
  evidence: ReadonlyMap<string, SummaryEvidence>,
): SuggestionsContent['translationGroups'] {
  const levels = { basic: 0, intermediate: 1, advanced: 2 };
  const frequencies = { common: 0, occasional: 1, rare: 2 };
  const ranked = groups.map((group, index) => ({
    group,
    index,
    level: group.priority ? levels[group.priority.level] : 3,
    frequency: group.priority ? frequencies[group.priority.frequency] : 3,
    // Legacy reports have no priority metadata; preserve their saved order.
    recurrence: group.priority ? new Set(group.evidenceIds.map((id) => evidence.get(id)?.questionId)).size : 0,
  }));
  ranked.sort((left, right) => left.level - right.level || left.frequency - right.frequency ||
    right.recurrence - left.recurrence || left.index - right.index);

  return ranked.slice(0, MAX_TRANSLATION_SUGGESTIONS).map((item) => item.group);
}

export function validateSuggestionsContent(
  output: unknown,
  summary: StudySummary,
  options: { requirePriority?: boolean } = {},
): SuggestionsContent {
  const parsed = suggestionsContentSchema.safeParse(output);

  if (!parsed.success) {
    throw new RequestError(502, 'AI 学习建议格式无效，请重试');
  }

  const content = parsed.data;
  const spellingTopics = new Set(summary.words.filter((word) => (word.spelling.errors ?? 0) >= 2).map((word) => word.topicId));
  const suppliedTopics = new Set(content.spellingSuggestions.map((item) => item.topicId));
  const errorEvidence = new Map(summary.evidence
    .filter((item) => item.kind === 'translation' && isTranslationError(item.grade))
    .map((item) => [item.id, item]));
  const errorTypes = new Set<string>();

  if (options.requirePriority && content.translationGroups.some((group) => !group.priority)) {
    throw new RequestError(502, 'AI 翻译建议缺少复习优先级，请重试');
  }

  if (suppliedTopics.size !== content.spellingSuggestions.length || suppliedTopics.size !== spellingTopics.size ||
    [...suppliedTopics].some((topicId) => !spellingTopics.has(topicId))) {
    throw new RequestError(502, 'AI 拼写建议缺失、重复或引用了无效单词，请重试');
  }

  for (const group of content.translationGroups) {
    const errorType = group.errorType.normalize('NFKC').replace(/\s+/gu, '').toLowerCase();
    const references = new Set(group.evidenceIds);
    const exampleQuestions = new Set<string>();

    if (errorTypes.has(errorType) || references.size !== group.evidenceIds.length ||
      group.evidenceIds.some((id) => !errorEvidence.has(id))) {
      throw new RequestError(502, 'AI 翻译建议分类重复或引用了无效学习记录，请重试');
    }

    errorTypes.add(errorType);

    for (const example of group.examples) {
      const evidence = errorEvidence.get(example.evidenceId);

      if (!evidence || !references.has(example.evidenceId) || exampleQuestions.has(evidence.questionId)) {
        throw new RequestError(502, 'AI 翻译建议例句重复或引用了无效学习记录，请重试');
      }

      exampleQuestions.add(evidence.questionId);

      if (example.errorSpanIndices !== undefined) {
        example.errorSpanIndices = [...new Set(example.errorSpanIndices)]
          .filter((index) => evidence.errorSpans?.[index] !== undefined)
          .sort((left, right) => left - right);
      }
    }

    const referencedQuestions = new Set(group.evidenceIds.map((id) => errorEvidence.get(id)?.questionId));

    if (exampleQuestions.size !== referencedQuestions.size) {
      throw new RequestError(502, 'AI 翻译建议遗漏了错误句子，请重试');
    }
  }

  if (errorEvidence.size > 0 && content.translationGroups.length === 0) {
    throw new RequestError(502, 'AI 翻译建议未提供待提升项，请重试');
  }

  content.translationGroups = prioritizeTranslationGroups(content.translationGroups, errorEvidence);
  const spellingOrder = new Map(summary.words
    .filter((word) => (word.spelling.errors ?? 0) >= 2)
    .sort((left, right) => (right.spelling.errors ?? 0) - (left.spelling.errors ?? 0))
    .map((word, index) => [word.topicId, index]));
  content.spellingSuggestions.sort((left, right) => (spellingOrder.get(left.topicId) ?? 0) - (spellingOrder.get(right.topicId) ?? 0));

  return content;
}
