import { z } from 'zod';
import type { SummaryService } from '../../modules/summary/service.js';
import { RequestError } from '../../shared/request-error.js';
import { sendJson } from '../response.js';
import { streamEvents } from '../sse.js';
import { profilePath } from './types.js';
import type { HttpRoute } from './types.js';

const summaryBody = z.strictObject({ part: z.enum(['assessment', 'suggestions']).optional() });
const summaryPath = new RegExp(`^${profilePath}/study-summaries/([^/]+)(/generate)?$`);

export function summaryRoutes(service: SummaryService, heartbeatMs?: number): HttpRoute[] {
  return [
    {
      method: 'GET',
      matches: (path) => path === `${profilePath}/study-summaries`,
      prepare: ({ request, response }) => ({ userId }) => {
        const query = new URL(request.url ?? '/', 'http://agent.local').searchParams;
        const bookId = z.coerce.number().int().positive().safeParse(query.get('bookId'));

        if (!bookId.success) {
          throw new RequestError(400, '请选择有效的词书');
        }

        sendJson(response, 200, { code: 200, data: service.list(userId, bookId.data, query.get('cursor')) });
      },
    },
    ...[false, true].map((generate): HttpRoute => ({
      method: generate ? 'POST' : 'GET',
      matches: (path) => {
        const match = path.match(summaryPath);

        return !!match && (generate ? match[2] === '/generate' : !match[2]);
      },
      body: generate ? { allowEmpty: true } : undefined,
      prepare: ({ response, body, path }) => {
        const parsed = generate ? summaryBody.safeParse(body) : null;

        if (parsed && !parsed.success) {
          throw new RequestError(400, '请选择有效的小结生成部分');
        }

        return async ({ userId }) => {
          const id = z.string().uuid().safeParse(path.match(summaryPath)?.[1]);

          if (!id.success) {
            throw new RequestError(400, '学习小结编号无效');
          }

          if (!generate) {
            sendJson(response, 200, { code: 200, data: service.get(userId, id.data) });

            return;
          }

          const operation = service.open(userId, id.data, parsed?.success ? parsed.data.part : undefined);
          await streamEvents(response, heartbeatMs, async ({ signal, send }) => {
            const summary = await operation.run(signal, (current) => send('progress', { summary: current }));
            send('done', { summary });
          });
        };
      },
    })),
  ];
}
