import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createJsonGenerator } from '../src/infrastructure/ai/client.js';

async function fixture(t: TestContext, respond: (response: ServerResponse) => void) {
  const requests: unknown[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];

    for await (const chunk of request) {
      chunks.push(Buffer.from(chunk));
    }

    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.flushHeaders();
    respond(response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  return {
    requests,
    generate: createJsonGenerator({
      baseURL: `http://127.0.0.1:${address.port}/v1`, apiKey: 'test-key', model: 'test-model',
      maxOutputTokens: 1234, tokenLimitField: 'max_tokens',
    }),
  };
}

function sendChunk(response: ServerResponse, content: string, finishReason: string | null = null): void {
  response.write(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: finishReason }] })}\n\n`);
}

test('shared AI client reports text increments before returning validated JSON and preserves request settings', async (t) => {
  const parts = ['{"value":', '"学习 😀"', '}'];
  const f = await fixture(t, (response) => {
    for (const part of parts) {
      sendChunk(response, part);
    }

    sendChunk(response, '', 'stop');
    response.end('data: [DONE]\n\n');
  });
  const deltas: string[] = [];
  let finished = false;
  const result = await f.generate('instructions', { word: 'avoid' }, new AbortController().signal, (text) => {
    assert.equal(finished, false);
    deltas.push(text);
  });
  finished = true;
  assert.deepEqual(result, { value: '学习 😀' });
  assert.deepEqual(deltas, parts);
  assert.deepEqual(f.requests, [{
    model: 'test-model',
    messages: [{ role: 'system', content: 'instructions' }, { role: 'user', content: '{"word":"avoid"}' }],
    stream: true, response_format: { type: 'json_object' }, max_tokens: 1234,
  }]);
});

test('aborting the shared AI client rejects with the caller reason and closes the model stream without retrying', async (t) => {
  let disconnected = Promise.resolve();
  const f = await fixture(t, (response) => {
    disconnected = once(response, 'close').then(() => {});
    sendChunk(response, '{"value":');
  });
  const controller = new AbortController();
  const reason = new Error('test cancellation');
  await assert.rejects(
    f.generate('instructions', {}, controller.signal, () => controller.abort(reason)),
    (error) => error === reason,
  );
  await disconnected;
  assert.equal(f.requests.length, 1);
});
