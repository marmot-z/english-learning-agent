import { z } from 'zod';
import { RequestError } from '../../shared/request-error.js';
import type { RouteResult } from './types.js';

const rationale = z.string().trim().min(1).transform((text) => {
  const characters = [...text];

  return characters.length > 100 ? `${characters.slice(0, 99).join('')}…` : text;
});
const topicIds = z.array(z.number().int().positive());
const routeResult = z.strictObject({ rationale, topicIds });
const routeOutline = z.strictObject({
  rationale,
  categories: z.array(z.strictObject({
    name: z.string().trim().min(1),
    description: z.string().trim().min(1),
    orderingRule: z.string().trim().min(1),
  })).min(1),
});

export function parseRouteOutline(value: unknown): z.infer<typeof routeOutline> {
  const parsed = routeOutline.safeParse(value);

  if (!parsed.success) {
    throw new RequestError(502, 'AI 返回的路线分类格式不正确，请重试');
  }

  return parsed.data;
}

export function parseTopicIds(value: unknown, expectedIds: ReadonlySet<number>): number[] {
  const parsed = z.strictObject({ topicIds }).safeParse(value);

  if (!parsed.success || parsed.data.topicIds.some((id) => !expectedIds.has(id))) {
    throw new RequestError(502, 'AI 返回的单词顺序格式错误或包含词书外的单词，请重试');
  }

  return parsed.data.topicIds;
}

export function validateRoute(value: unknown, expectedIds: number[]): RouteResult {
  const parsed = routeResult.safeParse(value);

  if (!parsed.success) {
    throw new RequestError(502, 'AI 返回的学习路线格式不正确，请重试');
  }

  const expected = new Set(expectedIds);
  const actual = new Set(parsed.data.topicIds);

  if (
    parsed.data.topicIds.length !== expected.size ||
    actual.size !== expected.size ||
    parsed.data.topicIds.some((id) => !expected.has(id))
  ) {
    throw new RequestError(502, 'AI 返回的单词顺序不完整或包含重复单词，请重试');
  }

  return parsed.data;
}
