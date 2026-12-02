import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readServerConfig } from '../src/config.js';

test('internal planning configuration defaults to a disabled key and a thirty-minute timeout', () => {
  const config = readServerConfig({}, []);
  assert.equal(config.internalApiKey, undefined);
  assert.equal(config.routeTimeoutMs, 1_800_000);
  const configured = readServerConfig({ LEARNING_AGENT_INTERNAL_API_KEY: ' test-key ', LEARNING_AGENT_ROUTE_TIMEOUT_MS: '60000' }, []);
  assert.equal(configured.internalApiKey, 'test-key');
  assert.equal(configured.routeTimeoutMs, 60_000);
});

test('planning timeout rejects invalid timer values before startup', () => {
  for (const value of ['', '0', '-1', '1.5', 'invalid', 'Infinity', '2147483648']) {
    assert.throws(() => readServerConfig({ LEARNING_AGENT_ROUTE_TIMEOUT_MS: value }, []), /LEARNING_AGENT_ROUTE_TIMEOUT_MS/);
  }
});
