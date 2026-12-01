import type { IncomingMessage } from 'node:http';
import { RequestError } from '../shared/request-error.js';

export async function readBody(request: IncomingMessage, limit = 4096, allowEmpty = false): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;

    if (size > limit) {
      throw new RequestError(413, '请求体过大');
    }

    chunks.push(bytes);
  }

  if (allowEmpty && size === 0) {
    return {};
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new RequestError(400, '请选择有效的词书');
  }
}
