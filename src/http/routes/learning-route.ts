import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { RouteService } from '../../modules/learning-route/service.js';
import { RequestError } from '../../shared/request-error.js';
import { sendJson } from '../response.js';
import type { HttpRoute } from './types.js';

const pathPattern = /^\/api\/learning-agent\/internal\/books\/([^/]+)\/learning-route$/;
const bookIdSchema = z.coerce.number().int().positive();

export function learningRouteRoutes(service: RouteService, internalApiKey?: string): HttpRoute[] {
  return [{
    method: 'POST',
    matches: (path) => pathPattern.test(path),
    prepare: ({ request, response, path }) => {
      if (!internalApiKey) {
        throw new RequestError(503, '后台接口密钥尚未配置');
      }

      const key = request.headers['x-learning-agent-key'];
      const digest = (value: string) => createHash('sha256').update(value).digest();

      if (typeof key !== 'string' || !timingSafeEqual(digest(key), digest(internalApiKey))) {
        throw new RequestError(403, '后台接口密钥无效');
      }

      const parsed = bookIdSchema.safeParse(path.match(pathPattern)?.[1]);

      if (!parsed.success) {
        throw new RequestError(400, '词书 ID 必须为正整数');
      }

      return async ({ token }) => {
        const controller = new AbortController();
        const onClose = () => controller.abort();
        response.once('close', onClose);

        if (response.destroyed) {
          controller.abort();
        }

        try {
          const result = await service.plan(token, parsed.data, controller.signal);
          sendJson(response, 200, { code: 200, data: result });
        } finally {
          response.removeListener('close', onClose);
        }
      };
    },
  }];
}
