import type { IncomingMessage } from 'node:http';
import { RequestError } from '../shared/request-error.js';

export interface Identity {
  userId: number;
  token: string;
}

export function readAccessToken(request: IncomingMessage): string {
  const token = request.headers.access_token;

  if (typeof token !== 'string' || !token.trim()) {
    throw new RequestError(401, '请重新登录');
  }

  return token;
}
