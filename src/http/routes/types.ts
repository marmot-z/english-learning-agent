import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Identity } from '../auth.js';

export const profilePath = '/api/learning-agent/profile';

export interface RouteContext {
  request: IncomingMessage;
  response: ServerResponse;
  path: string;
  body: unknown;
}

export interface HttpRoute {
  method: 'GET' | 'PUT' | 'POST';
  matches(path: string): boolean;
  body?: { limit?: number; allowEmpty?: boolean };
  prepare(context: RouteContext): (identity: Identity) => void | Promise<void>;
}
