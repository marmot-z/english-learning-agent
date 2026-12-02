import { resolve } from 'node:path';
import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';

export function loadEnvironment(): void {
  try {
    loadEnvFile(new URL('../.env', import.meta.url));
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      throw error;
    }
  }
}

export function readServerConfig(environment: NodeJS.ProcessEnv = process.env, args: string[] = process.argv) {
  const host = environment.LEARNING_AGENT_HOST?.trim() || '127.0.0.1';
  const port = Number(environment.LEARNING_AGENT_PORT ?? '18034');

  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('LEARNING_AGENT_PORT 必须是 1 到 65535 之间的整数。');
  }

  const defaultHelperUrl = args.includes('--development') ? 'https://www.baicizhan-helper.cn' : 'http://127.0.0.1:18033';
  const helperBaseUrl = new URL(environment.BAICIZHAN_HELPER_API_BASE_URL?.trim() || defaultHelperUrl);

  if (
    !['http:', 'https:'].includes(helperBaseUrl.protocol) ||
    helperBaseUrl.username ||
    helperBaseUrl.password ||
    helperBaseUrl.search ||
    helperBaseUrl.hash
  ) {
    throw new Error('BAICIZHAN_HELPER_API_BASE_URL 必须是助手代理的 HTTP 或 HTTPS 根地址。');
  }

  const projectRoot = fileURLToPath(new URL('..', import.meta.url));
  const databasePath = resolve(projectRoot, environment.LEARNING_AGENT_DB_PATH?.trim() || '.data/learning-agent-web.sqlite');
  const internalApiKey = environment.LEARNING_AGENT_INTERNAL_API_KEY?.trim();
  const routeTimeoutMs = Number(environment.LEARNING_AGENT_ROUTE_TIMEOUT_MS ?? '1800000');

  if (!Number.isSafeInteger(routeTimeoutMs) || routeTimeoutMs < 1 || routeTimeoutMs > 2_147_483_647) {
    throw new Error('LEARNING_AGENT_ROUTE_TIMEOUT_MS 必须是 1 到 2147483647 之间的整数。');
  }

  return { host, port, helperBaseUrl, databasePath, internalApiKey, routeTimeoutMs };
}

export interface GeneratorConfig {
  baseURL?: string;
  apiKey?: string;
  model?: string;
  maxOutputTokens?: number;
  tokenLimitField?: string;
}

export function readModelConfig(): GeneratorConfig {
  return {
    baseURL: process.env.OPENAI_BASE_URL?.trim(),
    apiKey: process.env.OPENAI_API_KEY?.trim(),
    model: process.env.OPENAI_MODEL?.trim(),
    maxOutputTokens: Number(process.env.OPENAI_MAX_OUTPUT_TOKENS || 32768),
    tokenLimitField: process.env.OPENAI_TOKEN_LIMIT_FIELD || 'max_completion_tokens',
  };
}
