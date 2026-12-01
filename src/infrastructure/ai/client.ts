import OpenAI from 'openai';
import { readModelConfig } from '../../config.js';
import type { GeneratorConfig } from '../../config.js';
import { RequestError } from '../../shared/request-error.js';

const defaultMessages = {
  configuration: 'AI 服务尚未配置，请配置模型连接后重试',
  budget: 'AI 输出预算配置无效，请检查模型配置',
  tooLong: 'AI 返回内容过长，请减少每日新学数量后重试',
  truncated: 'AI 输出被截断，请调整输出预算或每日新学数量',
  incomplete: 'AI 未完整返回内容，请重试',
  json: 'AI 返回的 JSON 格式不正确，请重试',
  failed: 'AI 内容生成失败，请检查模型配置后重试',
};

export function createJsonGenerator(config?: GeneratorConfig, messages = defaultMessages) {
  return async (
    instructions: string, input: unknown, signal: AbortSignal, onDelta?: (text: string) => void,
  ): Promise<unknown> => {
    const settings = config ?? readModelConfig();

    if (!settings.baseURL || !settings.apiKey || !settings.model) {
      throw new RequestError(503, messages.configuration);
    }

    const maxTokens = settings.maxOutputTokens ?? 32768;
    const field = settings.tokenLimitField ?? 'max_completion_tokens';

    if (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || !['max_tokens', 'max_completion_tokens'].includes(field)) {
      throw new RequestError(503, messages.budget);
    }

    try {
      const client = new OpenAI({ baseURL: settings.baseURL, apiKey: settings.apiKey, maxRetries: 0, timeout: 600_000 });
      const stream = await client.chat.completions.create(
        {
          model: settings.model,
          messages: [
            { role: 'system', content: instructions },
            { role: 'user', content: JSON.stringify(input) },
          ],
          stream: true,
          response_format: { type: 'json_object' },
          ...(field === 'max_tokens' ? { max_tokens: maxTokens } : { max_completion_tokens: maxTokens }),
        },
        { signal },
      );
      let content = '';
      let finishReason: string | null = null;

      for await (const chunk of stream) {
        signal.throwIfAborted();
        const choice = chunk.choices[0];
        const text = choice?.delta.content ?? '';
        content += text;
        finishReason = choice?.finish_reason ?? finishReason;

        if (content.length > 1_000_000) {
          throw new RequestError(502, messages.tooLong);
        }

        if (text) {
          onDelta?.(text);
        }
      }

      signal.throwIfAborted();

      if (finishReason !== 'stop') {
        throw new RequestError(
          502,
          finishReason === 'length' ? messages.truncated : messages.incomplete,
        );
      }

      try {
        return JSON.parse(content) as unknown;
      } catch {
        throw new RequestError(502, messages.json);
      }
    } catch (error) {
      signal.throwIfAborted();

      if (error instanceof RequestError) {
        throw error;
      }

      throw new RequestError(502, messages.failed);
    }
  };
}
