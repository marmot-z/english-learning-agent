import { createAgentServer, openRepositories } from './bootstrap.js';
import { loadEnvironment, readServerConfig } from './config.js';

loadEnvironment();
const { host, port, helperBaseUrl, databasePath, internalApiKey, routeTimeoutMs } = readServerConfig();
const repositories = openRepositories(databasePath);
const server = createAgentServer(helperBaseUrl, repositories, { internalApiKey, routeTimeoutMs });
server.on('close', () => repositories.close());

server.listen(port, host, () => {
  console.log(`英语学习 Agent 已监听 ${host}:${port}`);
  console.log(`助手代理地址 ${helperBaseUrl.origin}`);
});
