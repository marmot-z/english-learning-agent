# 英语学习 Agent Web 后端

这是供百词斩助手 Web 接入的独立 Node.js 服务。需要 Node.js 22.13 或更高版本。使用 nvm 时可先运行 `nvm use 22`。

## 代码结构

源码按业务功能组织，HTTP 接入和公共基础能力单独管理：

```text
src/
├── server.ts                  # 加载配置、启动监听、关闭数据库
├── bootstrap.ts               # 创建并组装仓储、客户端、服务、路由
├── config.ts                  # 服务和模型配置，模型配置按请求校验
├── http/
│   ├── app.ts                 # HTTP 分发和统一错误边界
│   ├── auth.ts                # 访问令牌校验；通过注入的 Helper 方法核验身份
│   ├── request.ts             # 请求体读取与大小限制
│   ├── response.ts            # JSON 响应
│   ├── sse.ts                 # 事件发送、心跳、连接清理
│   └── routes/                # 档案、后台词书路线、准备、学习、小结接口
├── modules/
│   ├── profile/               # 档案、选书、计划及其存储
│   ├── learning-route/        # 词书共享存储、分类规划、排序与校验
│   ├── words/                 # 单词结构、逐词准备、内容生成与缓存
│   ├── study/                 # 学习状态机、翻译批改、会话与提交回执
│   ├── summary/               # 统计证据、评分与建议、校验、历史存储
│   ├── learning-tasks.ts      # 每个应用实例的学习任务协调器
│   └── repositories.ts        # 分离的业务仓储接口集合
├── infrastructure/
│   ├── ai/client.ts           # 模型连接、JSON 请求与流式读取
│   ├── helper/client.ts       # 助手 Proxy 协议适配和数据转换
│   └── database/              # SQLite 连接、建表升级、事务
└── shared/request-error.ts    # 公共错误类型
```

调用关系为 HTTP 路由 → 业务服务 → 仓储或注入的客户端。各功能的提示词和结果校验留在所属业务模块，公共 AI 客户端统一模型请求和 JSON 流式读取；路线规划由后台接口同步执行，完整校验及保存后返回 JSON。`study/session.ts` 和 `study/translation.ts` 保存纯学习规则、翻译结构与批注处理，不依赖模型客户端。

`openRepositories` 使用同一连接创建词书、档案、单词、会话和小结仓储，建表升级后恢复中断任务。会话完成的计数、日期、状态、提交回执和小结记录仍处于同一个事务中。构造单个仓储不会重置运行中的任务。

数据库的完整 DDL 统一维护在 [`src/infrastructure/database/schema.sql`](src/infrastructure/database/schema.sql)，包含全部 6 张业务表、字段中文注释及 3 个显式索引；兼容保留的旧字段会注明当前使用状态。启动迁移直接读取此文件，旧库补列继续由 `migrations.ts` 处理。`npm run build` 会将 SQL 原样复制到 `dist/infrastructure/database/schema.sql`，部署时需保留完整 `dist/` 目录。调整表结构时更新该 SQL，并为已有数据库补充相应迁移逻辑。

后台路线规划和 SSE 翻译批改随连接关闭取消；单词准备共享目标任务，最后一个订阅者退出才取消；小结评分与建议独立执行，页面离开后继续生成并缓存。学习任务状态按应用实例隔离，换书取消旧单词准备和批改任务，不影响词书共享路线的后台生成。

测试保留在 `test/`，使用本地模拟 Proxy、模型与临时数据库。`npm run build` 会先清理旧 `dist/`，生成入口仍为 `dist/server.js`。

## 本地开发

```sh
npm ci
npm run dev
```

默认监听 `127.0.0.1:18034`。可通过环境变量或项目根目录的 `.env` 设置 `LEARNING_AGENT_HOST` 和 `LEARNING_AGENT_PORT`。

开发时 Web 和 Agent 默认都使用 `https://www.baicizhan-helper.cn`。如果 Web 的 `API_PROXY_TARGET` 切到本地 Proxy，Agent 也要使用同一个地址。

```sh
BAICIZHAN_HELPER_API_BASE_URL=http://127.0.0.1:18033 npm run dev
```

前端 Vite 将 `/agent/*` 转发到本服务的 `/api/learning-agent/*`。更换 Agent 的地址或端口时，在 Web 的 `.env.development.local` 中同步设置 `LEARNING_AGENT_PROXY_TARGET`。经过 Web 请求 `GET /agent/health`，或直连 Agent 请求 `GET /api/learning-agent/health`，都应返回 `{"status":"ok"}`。

## 词书与学习档案

- `BAICIZHAN_HELPER_API_BASE_URL` 指向 Web 所用的同一个助手代理。Agent 使用请求中的 `access_token` 调用代理的 `/userInfoWithVip` 核验用户 ID，并通过 `/booksInfo` 查找词书。
- `LEARNING_AGENT_DB_PATH` 指定 Agent 的 SQLite 文件，默认 `.data/learning-agent-web.sqlite`。相对路径以项目根目录为基准，服务启动时创建 `user_agent_profile` 表。
- 对外的 `GET /agent/profile` 读取当前账号的档案，无记录时 `data` 为 `null`。`PUT /agent/profile/book` 接收 `{ "bookId": 123 }` 并返回更新后的档案。换书保存目录简介，并递增选书版本；不会触发 AI 规划。
- `learningRoute` 和 `wordOrder` 从当前词书的共享记录读取；`bookIntroduction` 优先使用共享词书简介，没有共享记录时沿用选书时保存的简介。所有账号使用同一份路线，已学记录和学习批次仍按账号隔离。
- 尚未规划的词书返回 `learningRoute=null`、`wordOrder=null`，页面显示“暂未规划，当前按词书原顺序学习”，允许开始学习。旧用户档案的路线字段保留在 SQLite 中，但停止读写，不自动迁移为共享路线。

## 后台预生成词书路线

`POST /api/learning-agent/internal/books/:bookId/learning-route` 是单词书同步规划接口，不依赖调用者的选书或选书版本，也不会修改其学习档案。通过 Web 代理时对应 `/agent/internal/books/:bookId/learning-route`。旧的 `/agent/profile/learning-route` 已移除，用户页面没有规划入口。

服务端配置：

| 变量 | 说明 |
| --- | --- |
| `LEARNING_AGENT_INTERNAL_API_KEY` | 后台专用密钥，仅保存在服务端和调用端；不配置时接口返回 503 |
| `LEARNING_AGENT_ROUTE_TIMEOUT_MS` | 整本词书规划总超时，默认 `1800000`（30 分钟），取正整数毫秒 |

请求需要同时携带有效的 `access_token` 和 `x-learning-agent-key`，无请求体。密钥缺失或错误返回 403；登录令牌缺失或失效返回 401；非法词书 ID 返回 400，目录中无此词书返回 404。同一服务实例同一本词书已有任务时返回 409，不同词书可分别执行。

```sh
curl --fail-with-body --max-time 1860 -X POST \
  'http://127.0.0.1:18034/api/learning-agent/internal/books/123/learning-route' \
  -H "access_token: ${HELPER_ACCESS_TOKEN}" \
  -H "x-learning-agent-key: ${LEARNING_AGENT_INTERNAL_API_KEY}"
```

成功响应为 `{ "code": 200, "data": { "topicIds": [11, 22, 33], "rationale": "先学核心表达，再按日常场景展开，逐步提高难度。" } }`。每次调用均重新规划，无缓存直返或强制参数；后续可由调用端逐本执行。不提供批量任务或状态查询接口。

规划流程：

1. 通过既有 `roadmap → wordListWordMetaV2` 获取全书词表，元信息每批 200 条串行加载，缺失拼写补查一次。输入 AI 的单词统一为 `{ topicId, word, means }`。
2. 首次向 AI 提供词书名称、简介和全部单词，返回有顺序的大分类（名称、范围与目标、内部排序原则）和中文路线概要。
3. 依次为每类调用 AI；每次提供全部单词、整体分类、当前分类及已分配 topicId，选出当前类的所有单词并内部排序。
4. 按分类和内部顺序拼接，重复 ID 保留首次出现的位置。以集合差检查遗漏；仅将遗漏单词交给 AI 再排序一次，追加到末尾。
5. 校验最终列表与原词书集合完全一致且无重复；无效格式、词书外 ID 或补排仍不完整时返回 502。概要最多 100 个 Unicode 字符，含标点和英文字母，超长时截短，省略号计入限制。

启动迁移新增 `agent_book`，包含 `book_id`（主键）、`book_name`、`book_introduction`、`learning_route`、`word_order`（topicId JSON 数组）、`created_at` 和 `updated_at`。分类及中间结果不保存。全部成功后通过单条 upsert 原子更新词书资料和路线，保留首次创建时间；取词、AI、数据库失败、超时或断连都保留旧结果，超时返回 504。

已有学习批次的选词顺序保持固定，后台重建不打断学习；新批次使用最新共享路线。更新时先备份 SQLite 并部署 Agent，再部署 Web。客户端等待时间和经过的网关超时须超过规划总超时；默认配置建议至少 31 分钟。密钥不进入前端配置、页面或响应。

## 准备学习单词

“开始学习”创建或恢复本词书的固定学习批次，只准备当前第一个未完成单词的完整资源即可进入学习页。学习当前词时，Web 预加载紧邻下一词的资料和 AI 内容；切换时若资源未就绪则显示 loading，失败可原地重试。新词依次完成基础信息、搭配、拼写、翻译批改和例句听写；复习词先于新词，按下述复习流程进行。

- `GET /agent/profile` 增加 `dailyNew`、`dailyReview`。`PUT /agent/profile/plan` 接收 `{ "dailyNew": 10, "dailyReview": 5 }`，返回完整档案；两项须为非负安全整数，按账号保存，切换词书时沿用。两项分别作为每批新词和复习词的数量上限。
- `POST /agent/profile/prepare-words` 接收 `{ "bookId": 123, "bookRevision": 1 }`，从词书共享路线的 `word_order` 按顺序取前 `dailyNew` 个未学词，只排除当前账号、当前词书中 `learning_count > 0` 的记录。不按日期锁定任务；剩余不足时返回实际数量，耗尽时返回空列表。尚无共享路线时先读取 roadmap，按 topicId 首次出现去重后使用原词书顺序，不保存为 AI 路线。
- Agent 每次只加载 roadmap 和一个目标词的详情、听力选项，不继续准备后续词。roadmap 的 options topicId 会解析为拼写和中文释义，干扰词不创建学习记录；明确缺失的资源允许跳过对应环节，请求异常须重试。`/word/{topicId}` 的 `bookId` 使用 roadmap 条目的 `word_level_id`，同时传入 `tagId` 和 `channel=STUDY`。缺少音标、读音或例句允许预览，缺少有效拼写或 topic 不匹配则该词失败，不使用后续词替换。
- 新表 `user_agent_word_learning` 以 `(user_id, book_id, topic_id)` 为主键，保存拼写、学习次数、错误次数、资料缓存 `word_details`、AI JSON `last_ai_content`、创建时间及更新时间。取得有效拼写后先保存资料和零次记录；补充内容保留原有次数和创建时间。资料和 AI 缓存均为 v2，带来源 TopicKey；旧缓存按需升级。媒体或选项补齐不会使输入词义未变的合格 AI 缓存失效。
- 对当前目标词资料有效且 AI 缺失时单独调用一次模型，使用下文相同的模型配置；不自动重发。每词生成 1～3 个常用含义、1～3 个含用法介绍和双语用例的搭配（通常 1～2 个），每个搭配通过唯一 collocationId 对应一道不同于教学例句的翻译题，附参考英文和句式提示。完整 JSON 返回后校验目标词；缺失、重复或字段无效时该词失败，额外词不保存。截断或无法解析时不保存任何未校验 AI 内容。
- 重复准备复用有效资料和 AI；失败重试只补齐该词缺失内容。同一账号、词书版本、会话和目标词共享一个准备请求，最后一个订阅者退出时才取消；已保存记录保留。词书后台规划可与学习准备同时执行，换书中止旧准备并保留该词书批次；每日数量和路线修改从下一批生效。资源写入事务合并最新会话，不覆盖答题、草稿或批改状态，预加载下一词不增加学习 revision。

- `POST /agent/profile/study-session/prepare-word` 接收 `{ "sessionId": "UUID", "bookRevision": 1, "topicId": 123 }`，服务端仅允许准备当前词或紧邻下一词，且当前词必须先就绪才能预取下一词。成功发送 `word_ready` 后以 `{ type: "done", sessionId, word }` 结束；失败发送 `error`，保留当前学习进度。

复习选词仅限当前用户、当前词书 `learning_count > 0` 且 `updated_at` 早于北京时间今天零点的记录，按更新时间升序、topicId 升序取最多 `dailyReview` 个。有缺失或无效的 v2 `last_ai_content` 时顺延补选，不足则少选。`dailyNew = 0` 时仍可创建纯复习批次；已创建批次不重新选词。

复习素材从原 AI 内容读取全部搭配和原句，每词一次模型调用，仅生成每个搭配的填空题和正确答案。`reviewContent.clozeExercises` 包含 `{ collocationId, chinese, parts, answers }`，`parts.length = answers.length + 1`。每道填空通常2个空，最多4个，每空仅一个单词；连续空位最多3个，须由可见英文单词打断，标点不算间隔。超过3个单词的搭配保留中间连接词或词组，例如 `_ _ to do _`，用明确中文和英文骨架限制填法。新生成素材校验这些数量与连续空位限制；既有会话快照中的复习翻译题字段允许读取并忽略。复习只保存会话快照，不覆盖原 AI 缓存或更新逐词记录时间，也不获取听写干扰选项。

复习阶段为 `spelling → cloze → cloze_feedback`；查看结果后确认完成本词，进入下一词或结束批次，不要求填错后重做。填空全部作答后，通过现有 `grade-cloze` SSE 接口由服务端程序逐空校验，不调用 AI 批改。比较双方均转小写并删除所有非 `a–z` 字符；归一化后为空的输入判错，不容忍缺少复数／第三人称单数 s、拼写错误或同义替换。一题所有空位一致才正确，正确题无批注，错误题展示程序生成的错空说明和正确填法，每道错误题累计一次。复习沿用拼写提示、独立拼写重试及音频异常跳过。服务启动时，未完成旧复习会话的 `review_usage`、`translation`、`feedback` 阶段恢复到已保存的填空结果页；缺少完整结果时返回填空，保留输入，不追溯更改历史统计。复习会话清除旧翻译草稿并更新版本，防止旧页面覆盖进度。`reviewTopicIds` 为固定队列前缀；缺少该字段的旧会话按纯新词恢复。`save_draft` 支持 `clozeAnswers: { [collocationId]: string[] }`。

准备接口返回 `text/event-stream`，每 10 秒发送心跳，每个目标词准备超时 10 分钟。Web 路径 `/agent/profile/*` 对应服务端 `/api/learning-agent/profile/*`。

| SSE 事件 | 数据 |
| --- | --- |
| `selected` | `{ type, topicIds }`，固定本次选中的顺序 |
| `progress` | `{ type, stage, completed, total }`，stage 为 `loading_details`、`generating`、`saving` |
| `word_ready` | `{ type, word: { topicId, details, aiContent, reviewContent? } }`，仅在校验及保存成功后发送 |
| `word_error` | `{ type, topicId, message }`，初始化当前词失败，可重试该词 |
| `done` | `{ type, sessionId, topicIds, succeeded, failed, complete, readyToStudy }`，仅初始接口；succeeded 为已准备前缀长度，failed 仅计本次尝试失败词数，complete 表示整批资源齐，readyToStudy 表示当前词可学习。空列表 complete=true、readyToStudy=false、sessionId=null |
| `error` | `{ type, code, message }`，任务终止；冲突为 409，超时为 504 |

初始化先发送完整已准备前缀的 `word_ready`，再按需准备当前词。学习会话 `words` 可是 `topicIds` 的连续前缀；当前资源缺失时 status=preparing，仅 currentIndex 到达 topicIds 末尾才完成批次，刷新会恢复已保存进度。旧的完整资源会话继续兼容。

SSE 建立前的错误使用普通 HTTP JSON。中途断连且未收到 `done` 不算完成。普通业务或服务错误保留登录态，仅确认的 401 要求重新登录。

## 生产部署

```sh
npm ci
npm run check
npm run build
npm test
npm start
```

生产进程监听 `127.0.0.1:18034`，默认连接同机 Proxy `http://127.0.0.1:18033`。通过项目根目录的 `.env` 或进程环境设置生产配置。将 `LEARNING_AGENT_DB_PATH` 指到服务用户可写的持久目录，以便更新程序时保留学习档案。

Nginx 将同域 `/agent/*` 映射到本服务的 `/api/learning-agent/*`，并保留 `access_token` 请求头。普通接口走同机 Proxy，登录后在 Web 的 `/page/learning-agent` 使用 Agent 功能。

## 模型配置

学习路线规划、内容准备和翻译批改共用以下服务端模型变量。健康检查和选书独立于模型配置，未配置时生成接口会明确提示，仍可保留选书和已缓存内容。

| 变量 | 开发环境 | 部署环境 |
| --- | --- | --- |
| `OPENAI_BASE_URL` | CLIProxyAPI 的 API 根地址，保留 `/v1` | 阿里云百炼工作空间的 OpenAI 兼容根地址，保留 `/compatible-mode/v1` |
| `OPENAI_API_KEY` | CLIProxyAPI 访问密钥 | 阿里云百炼 API Key |
| `OPENAI_MODEL` | CLIProxyAPI 提供的模型名称 | 百炼工作空间支持的 Qwen 模型名称 |
| `OPENAI_MAX_OUTPUT_TOKENS` | 默认 `32768` | 按模型能力配置，需容纳单个分类的完整排序或遗漏补排结果 |
| `OPENAI_TOKEN_LIMIT_FIELD` | 默认 `max_completion_tokens` | 服务需要旧参数时设为 `max_tokens` |

模型须支持 Chat Completions、流式响应和 `response_format: { "type": "json_object" }`，并有足够上下文及输出额度容纳 3,000～4,000 词。兼容参数通过配置指定，不自动重发探测；SDK 自动重试已关闭。每次模型调用沿用 10 分钟超时，整本规划默认 30 分钟。分类拼接后允许对遗漏词补排一次；输出截断、格式无效或最终仍不完整时不保存，不自动重发失败的模型请求。

生产 Nginx 的 `/agent/` 代理需要允许长连接，后台同步规划的读取超时须覆盖整本规划总超时；SSE 学习接口需要关闭缓冲，服务端返回 `X-Accel-Buffering: no`。自动测试使用本地模拟模型验证 4,000 词分阶段规划和完整保存；真实模型验收需要配置上述三个模型连接变量。

更新时先备份持久 SQLite，再部署 Agent，最后部署 Web，使每日计划字段和准备接口先就绪。数据库补列、新建学习记录表在 Agent 启动时执行，请保留原有 SQLite 文件。单词学习内容被模型截断时，调整输出预算后重试该词。Agent 和 Web 须同时更新以支持 readyToStudy 和逐词准备接口。

## 新词学习与进度恢复

- 独立页面 `/page/learning-agent/study`：基础信息 → 逐个搭配 → 拼写 → 全部翻译题批改 → 例句听写。搭配支持上一个/下一个切换，位置随会话保存，仅最后一页提供“开始拼写”。测试参考答案在批改后展示。
- 拼写忽略大小写和首尾空白，答错清空并重试；提示固定遮住约一半字母，开启后逐格补全缺失字母；按 Enter 校验，提示下答对后收起提示，必须重新独立拼写正确才能继续。答错清空并恢复无提示输入。音频优先遵循 Web 英美发音设置。
- 听写优先选择含目标词原形且有音频的例句，也接受百词斩明确给出的屈折变化；遮住全部匹配位置，正确选项采用句中词形，去重后的选项顺序随会话保存。答错时仅所选项边框变红并展示中文释义（过长省略），两秒后清空状态并重新播放例句，不推进。旧会话没有缓存释义时通过已有词典接口按需查询。
- 缺少音标、图片展示缺失状态；缺少单词音频或可用听写题时允许明确跳过并记录原因。播放失败可重试或跳过；自动播放被浏览器阻止时提供播放按钮。
- 翻译按本词全部题目一次调用模型。模型接收服务端保存的中文、参考英文、句式提醒和用户答案，接受自然同义表达，不强制使用目标词。逐题返回 `perfect`（完全正确）、`acceptable`（大致正确）、`pattern_only`（句型正确）或 `incorrect`（完全不对）、中文评语和建议译文。
- 所有等级均可确认后继续；修改译文会清除旧批改，须重新提交。模型结果必须覆盖全部且唯一对应的题目，完整验证后原子保存；失败保留答案，手动重试。
- `user_agent_study_session` 保存本批选词、不可变资料/AI 快照、阶段、搭配位置、输入、提示、批改、选项顺序和跳过原因。每账号每词书最多一个未完成批次。换书后切回可继续，即使当前路线为空或每日新学为零；每日数量和路线修改从下一批生效。
- Web 输入先写入按账号、词书和 sessionId 隔离的本地草稿，一秒防抖上传，失焦和页面内退出立即保存。恢复草稿校验会话版本和当前题目；旧页面写入返回 409，不能覆盖新进度。服务重启将未完成批改恢复为待提交，不自动消耗模型请求。
- 拼写/听写每次错误答案各累计一次；翻译每题 `pattern_only` 或 `incorrect` 各累计一次，提示和跳过不记错。完成本词所有可用环节后 learning_count 增加一次；计数、会话推进和提交回执处于同一事务。
- `user_agent_study_action` 以 `(session_id, action_id)` 保存提交回执。重复请求复用 actionId 和原请求体，返回已保存结果，不重复请求模型或计数；修改请求体须使用新 actionId。失败的批改须使用新 actionId 手动重试。

| Web 接口 | 输入与结果 |
| --- | --- |
| `GET /agent/profile` | 增加 `learnedCount` 与 `studySession: { id, status, completed, total } \| null`，只统计当前词书 learning_count > 0 的词 |
| `GET /agent/profile/study-session` | `{ bookRevision, session }`，当前未完成批次；没有未完成批次时返回最近完成批次，无记录则 null |
| `POST /agent/profile/study-session/actions` | 公共字段 `sessionId, bookRevision, expectedRevision, actionId`；type 为 `save_draft / hint / previous / next / spell / listen / skip`，服务端判定阶段和答案，返回完整 session |
| `POST /agent/profile/study-session/grade-translation` | 公共字段及 `answers: { [collocationId]: string }`；SSE `progress / done` 携带 session，`error` 携带 code/message，每十秒心跳，十分钟超时 |
| `POST /agent/profile/study-session/grade-cloze` | 公共字段及 `type: "grade_cloze", answers: { [collocationId]: string[] }`，SSE、版本校验、超时和幂等回执同翻译批改；批改后结果固定 |

学习动作/批改接口请求体上限 32 KiB，单题译文最多 2,000 字符；原档案接口保留 4 KiB 上限。所有接口从 access_token 验证账号，不接受客户端指定用户 ID。现有 `/api/learning-agent/*` 服务端映射保持一致。

## 学习结束小结

- 小结按“这次学得怎么样 → 学习了什么 → 待提升的地方”展示。单词概要包含常见中文释义、固定搭配，以及拼写、翻译、例句听写的错误次数／作答总次数，不展示答题过程。翻译建议区保留必要的错句与纠正示例，其余同类句子折叠。
- 完成最后一个单词时，在保存最终提交回执的同一事务内创建 `user_agent_learning_record`，以唯一 `session_id` 防止重复建档。记录包含用户、词书、新词与复习 topicId 列表、分数、评价、完整小结 JSON、学习完成时间和创建／更新时间。小结仅统计新词，复习列表保持为空；混合批次过滤复习动作并映射新词索引，纯复习批次不创建小结，完成后返回首页。
- 本批事实从成功提交回执生成后冻结，不读取跨批次累计错误数，也不随后续 AI 生成时间改变学习完成时间。拼写、翻译、听写分别统计，零错误单词同样保留；失败的模型批改不算作答，重复 actionId 不重复计数。资源跳过不算错误。
- 每份报告使用两次独立、并行的 AI 调用，沿用现有模型配置。两路均收到全部单词的错误次数、尝试次数、提示与跳过情况，以及所有 `pattern_only`、`incorrect` 翻译记录的题目、参考英文、提示、用户译文和批注；`perfect`、`acceptable` 不进入错误建议。
- **评分与评价**返回 `{ "score": 85, "evaluation": "一句简短评价" }`，分数为 AI 给出的 0–100 整数，评价最多 120 字。额外参考同一用户跨词书、本次学习之前最近三条已有 AI 评分评价的记录；历史不足不虚构进步。生成成功前分数为空，分数与评价一起保存。
- **改进建议**返回 `spellingSuggestions` 与 `translationGroups`。拼写至少错两次的单词逐词给一条简短记忆建议；翻译按具体错因合并规则，最多保留 5 项，不要求覆盖全部错误。AI 为各项给出 `priority: { level: basic/intermediate/advanced, frequency: common/occasional/rare }`，程序按基础程度、日常使用频率、本轮涉及的不同题目数依次排序取前五项，同优先级保持原顺序。引用实际错误证据和纠正句，同组同题不重复纠正，不把其他问题塞入一项来绕过数量限制。完整作答与错误统计保留，没有符合条件的问题时返回空列表，仍执行两次 AI 调用。已有小结没有优先级元数据时按原顺序取前五项，不额外调用模型。
- 翻译批改在现有请求中返回 `errorSpans: [{ start, end, text }]`，使用原始答案的 UTF-16 位置，起点包含、终点不包含；漏词使用 `start = end` 且 `text = ""`。程序校验原文、边界和重叠，无法可靠定位时不标注，完全正确的译文不保留错误区间。区间随成功批改回执和小结事实保存，不额外调用模型。
- 建议例句通过 `errorSpanIndices` 引用该证据中与当前错因相关的区间。Web 仅对被引用的原句片段显示红色下划线，漏词显示插入标记；不同错因保留各自的例句和标注。旧回执和旧小结缺少定位字段时继续按原文展示，不重新批改或回填。
- 两路各自保存状态、错误和尝试标识，成功部分不会被另一部分覆盖。初次打开自动生成待生成部分，刷新复用结果，同批同部分的并发请求共享任务，查看连接断开不取消生成。失败只由用户手动重试对应部分；超时或服务重启仅将运行中的部分标记失败。
- 历史列表按当前词书筛选，展示分数、评价和两路状态；按稳定的学习完成时间和批次编号排序，每页 20 条，通过不透明 cursor 继续读取。报告按拥有者读取，不依赖当前选书版本。本功能按新数据实现，不迁移或回填原有小教学缓存。

| Agent 接口 | 说明 |
| --- | --- |
| `GET /agent/profile/study-summaries?bookId=<id>&cursor=<cursor>` | `{ items: [{ sessionId, bookId, completedAt, totalWords, score, evaluation, assessmentStatus, suggestionsStatus }], nextCursor }`，cursor 可省略 |
| `GET /agent/profile/study-summaries/:sessionId` | 冻结的本批事实，以及 `assessment`、`suggestions` 两部分内容、状态和错误；GET 不启动 AI |
| `POST /agent/profile/study-summaries/:sessionId/generate` | 空请求体或 `{}` 启动 idle 部分并订阅运行中任务；`{ "part": "assessment" }` 或 `{ "part": "suggestions" }` 只重试指定部分，ready 结果复用 |

生成接口的 SSE `progress`、`done` 均携带完整 `{ summary }`。每部分保存成功或失败后推送 progress，本次请求涉及的部分全部结束后才发送 done，允许部分状态为 failed；一路失败不会取消另一路。全局 error 携带 code/message，保留十秒心跳和每部分十分钟超时。

后端实际路径沿用 `/api/learning-agent/profile/...`，Web 使用 `/agent/...` 映射。Agent 和 Web 需配套更新。仅确认的认证失败要求重新登录，普通模型或业务错误保留页面和已完成结果。

## 后续计划

- 导入百词斩助手已有的学习次数和学习计划。
- 根据已学单词的错误次数规划学习内容。
- 将学习记录回传到百词斩。
