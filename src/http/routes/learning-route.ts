import { z } from 'zod';
import type { RouteService } from '../../modules/learning-route/service.js';
import { RequestError } from '../../shared/request-error.js';
import { streamEvents } from '../sse.js';
import { profilePath } from './types.js';
import type { HttpRoute } from './types.js';

export const routeBody = z.strictObject({
  bookId: z.number().int().positive(),
  bookRevision: z.number().int().nonnegative(),
});

export function learningRouteRoutes(service: RouteService, heartbeatMs?: number): HttpRoute[] {
  return [{
    method: 'POST',
    matches: (path) => path === `${profilePath}/learning-route`,
    body: {},
    prepare: ({ response, body }) => {
      const route = routeBody.safeParse(body);

      if (!route.success) {
        throw new RequestError(400, '词书、选书版本或每日计划格式无效');
      }

      return async ({ userId, token }) => {
        const operation = service.open(userId, token, route.data);
        await streamEvents(response, heartbeatMs, async ({ signal, send }) => {
          await operation.run(signal, (event) => send(event.type, event));
        }, true);
      };
    },
  }];
}
