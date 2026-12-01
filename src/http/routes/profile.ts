import { z } from 'zod';
import type { ProfileService } from '../../modules/profile/service.js';
import { RequestError } from '../../shared/request-error.js';
import { sendJson } from '../response.js';
import { profilePath } from './types.js';
import type { HttpRoute } from './types.js';

const selectBookBody = z.strictObject({ bookId: z.number().int().positive() });
const planBody = z.strictObject({ dailyNew: z.number().int().nonnegative(), dailyReview: z.number().int().nonnegative() });

export function profileRoutes(service: ProfileService): HttpRoute[] {
  return [
    {
      method: 'GET',
      matches: (path) => path === profilePath,
      prepare: ({ response }) => async ({ userId, token }) => {
        sendJson(response, 200, { code: 200, data: await service.get(userId, token) });
      },
    },
    {
      method: 'PUT',
      matches: (path) => path === `${profilePath}/book`,
      body: {},
      prepare: ({ response, body }) => {
        const selection = selectBookBody.safeParse(body);

        if (!selection.success) {
          throw new RequestError(400, '词书、选书版本或每日计划格式无效');
        }

        return async ({ userId, token }) => {
          sendJson(response, 200, { code: 200, data: await service.selectBook(userId, token, selection.data.bookId) });
        };
      },
    },
    {
      method: 'PUT',
      matches: (path) => path === `${profilePath}/plan`,
      body: {},
      prepare: ({ response, body }) => {
        const plan = planBody.safeParse(body);

        if (!plan.success) {
          throw new RequestError(400, '词书、选书版本或每日计划格式无效');
        }

        return async ({ userId, token }) => {
          const data = await service.savePlan(userId, token, plan.data.dailyNew, plan.data.dailyReview);
          sendJson(response, 200, { code: 200, data });
        };
      },
    },
  ];
}
