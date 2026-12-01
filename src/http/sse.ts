import type { ServerResponse } from 'node:http';
import { RequestError } from '../shared/request-error.js';

export interface SseChannel {
  signal: AbortSignal;
  send(event: string, data: unknown): void;
}

export async function streamEvents(
  response: ServerResponse, heartbeatMs: number | undefined,
  execute: (channel: SseChannel) => Promise<void>, typedErrors = false,
): Promise<void> {
  if (response.destroyed) {
    return;
  }

  const controller = new AbortController();
  const onClose = () => controller.abort();
  response.once('close', onClose);
  response.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
  });
  response.flushHeaders();

  const send = (event: string, data: unknown) => {
    if (!response.destroyed && !response.writableEnded) {
      response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    }
  };
  const heartbeat = setInterval(() => {
    if (!response.destroyed && !response.writableEnded) {
      response.write(': heartbeat\n\n');
    }
  }, heartbeatMs ?? 10_000);

  try {
    await execute({ signal: controller.signal, send });
  } catch (error) {
    const failure = error instanceof RequestError ? error : new RequestError(500, '处理学习请求失败，请重试');
    const data = { code: failure.status, message: failure.message };
    send('error', typedErrors ? { type: 'error', ...data } : data);
  } finally {
    clearInterval(heartbeat);
    response.removeListener('close', onClose);
    controller.abort();

    if (!response.destroyed && !response.writableEnded) {
      response.end();
    }
  }
}
