import { z } from 'zod';

export const translationErrorSpanSchema = z.object({
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
  text: z.string().max(2000),
});
export type TranslationErrorSpan = z.infer<typeof translationErrorSpanSchema>;
export const translationErrorSpansSchema = z.array(translationErrorSpanSchema).max(32).catch([]).optional();

function isTextBoundary(text: string, offset: number): boolean {
  const before = text.charCodeAt(offset - 1);
  const after = text.charCodeAt(offset);

  return !(before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff);
}

export function normalizeTranslationErrorSpans(answer: string, value: unknown): TranslationErrorSpan[] {
  const parsed = translationErrorSpansSchema.safeParse(value);
  const spans = (parsed.success ? parsed.data ?? [] : []).filter((span) =>
    span.start <= span.end && span.end <= answer.length && answer.slice(span.start, span.end) === span.text &&
    isTextBoundary(answer, span.start) && isTextBoundary(answer, span.end),
  ).sort((left, right) => left.start - right.start || left.end - right.end);
  const result: TranslationErrorSpan[] = [];

  for (const span of spans) {
    const previous = result.at(-1);

    if (previous && (span.start < previous.end || (span.start === previous.start && span.end === previous.end))) {
      continue;
    }

    result.push(span);
  }

  return result;
}

export const translationGradeSchema = z.object({
  collocationId: z.string().trim().min(1),
  grade: z.enum(['perfect', 'acceptable', 'pattern_only', 'incorrect']),
  feedback: z.string().trim().min(1),
  suggestedEn: z.string().trim().min(1),
  errorSpans: translationErrorSpansSchema,
});
export const translationGradesSchema = z.object({ results: z.array(translationGradeSchema).min(1).max(3) });
export type TranslationGrade = z.infer<typeof translationGradeSchema>;
