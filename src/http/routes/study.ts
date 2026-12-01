import type { StudyService } from '../../modules/study/service.js';
import { actionSchema, gradeCommandSchema } from '../../modules/study/session.js';
import { RequestError } from '../../shared/request-error.js';
import { sendJson } from '../response.js';
import { streamEvents } from '../sse.js';
import { profilePath } from './types.js';
import type { HttpRoute } from './types.js';

export function studyRoutes(service: StudyService, heartbeatMs?: number): HttpRoute[] {
  return [
    {
      method: 'GET',
      matches: (path) => path === `${profilePath}/study-session`,
      prepare: ({ response }) => ({ userId }) => {
        sendJson(response, 200, { code: 200, data: service.current(userId) });
      },
    },
    {
      method: 'POST',
      matches: (path) => path === `${profilePath}/study-session/actions`,
      body: { limit: 32768 },
      prepare: ({ response, body }) => {
        return ({ userId }) => {
          const command = actionSchema.safeParse(body);

          if (!command.success) {
            throw new RequestError(400, '学习提交格式无效');
          }

          sendJson(response, 200, { code: 200, data: service.action(userId, command.data) });
        };
      },
    },
    {
      method: 'POST',
      matches: (path) => path === `${profilePath}/study-session/grade-translation`,
      body: { limit: 32768 },
      prepare: ({ response, body }) => {
        return async ({ userId }) => {
          const command = gradeCommandSchema.safeParse(body);

          if (!command.success) {
            throw new RequestError(400, '翻译提交格式无效');
          }

          if (response.destroyed) {
            return;
          }

          const operation = service.openGrade(userId, command.data);
          await streamEvents(response, heartbeatMs, async ({ signal, send }) => {
            await operation.run(signal, (event) => send(event.type, { session: event.session }));
          });
        };
      },
    },
  ];
}
