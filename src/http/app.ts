import { createServer } from 'node:http';
import { readAccessToken } from './auth.js';
import { readBody } from './request.js';
import { sendJson } from './response.js';
import type { HttpRoute } from './routes/types.js';
import { RequestError } from '../shared/request-error.js';

export function createHttpApp(routes: HttpRoute[], getUserId: (token: string) => Promise<number>) {
  return createServer(async (request, response) => {
    const path = request.url?.split('?', 1)[0] ?? '';

    if (request.method === 'GET' && path === '/api/learning-agent/health') {
      sendJson(response, 200, { status: 'ok' });

      return;
    }

    const route = routes.find((candidate) => candidate.method === request.method && candidate.matches(path));

    if (!route) {
      response.writeHead(404).end();

      return;
    }

    try {
      const token = readAccessToken(request);
      const body = route.body ? await readBody(request, route.body.limit, route.body.allowEmpty) : null;
      const handle = route.prepare({ request, response, path, body });
      const userId = await getUserId(token);
      await handle({ userId, token });
    } catch (error) {
      request.resume();

      if (error instanceof RequestError) {
        sendJson(response, error.status, { code: error.status, message: error.message });

        return;
      }

      console.error('处理 Agent 学习档案失败');
      sendJson(response, 500, { code: 500, message: '处理学习档案失败，请稍后重试' });
    }
  });
}
