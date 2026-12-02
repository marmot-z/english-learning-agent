import { z } from 'zod';
import type { PreparationService } from '../../modules/words/service.js';
import { RequestError } from '../../shared/request-error.js';
import { streamEvents } from '../sse.js';
import { profilePath } from './types.js';
import type { HttpRoute } from './types.js';

const preparationBody = z.strictObject({
  bookId: z.number().int().positive(),
  bookRevision: z.number().int().nonnegative(),
});

const prepareWordBody = z.strictObject({
  sessionId: z.string().uuid(),
  bookRevision: z.number().int().nonnegative(),
  topicId: z.number().int().positive(),
});

export function preparationRoutes(service: PreparationService, heartbeatMs?: number): HttpRoute[] {
  return [false, true].map((single): HttpRoute => ({
    method: 'POST',
    matches: (path) => path === (single ? `${profilePath}/study-session/prepare-word` : `${profilePath}/prepare-words`),
    body: {},
    prepare: ({ response, body }) => {
      const input = single ? prepareWordBody.safeParse(body) : preparationBody.safeParse(body);

      if (!input.success) {
        throw new RequestError(400, '词书、选书版本或每日计划格式无效');
      }

      return async ({ userId, token }) => {
        const operation = service.open(userId, token, input.data);
        await streamEvents(response, heartbeatMs, async ({ signal, send }) => {
          await operation.run(signal, (event) => send(event.type, event));
        }, true);
      };
    },
  }));
}
