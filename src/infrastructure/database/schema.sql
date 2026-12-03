-- 英语学习 Agent 当前完整建表 DDL（SQLite STRICT 表）。
-- 本文件是新库表结构与索引的统一维护入口，启动迁移会直接执行。
-- CREATE IF NOT EXISTS 不会升级已有表；旧库补列由同目录 migrations.ts 处理。
-- 时间戳均由应用写入 UTC ISO 8601 文本；日期字段单独注明业务时区。
-- SQLite 不支持列级 COMMENT，表和字段说明统一使用 SQL 注释。

-- 词书共享路线：所有用户复用同一本词书的规划结果。
CREATE TABLE IF NOT EXISTS agent_book (
  -- 百词斩词书 ID，正整数主键。
  book_id INTEGER PRIMARY KEY CHECK (book_id > 0),
  -- 规划时取得的词书名称。
  book_name TEXT NOT NULL,
  -- 规划时取得的词书简介；目录未提供时为空字符串。
  book_introduction TEXT NOT NULL,
  -- AI 学习路线概要，应用限制为最多 100 个字符。
  learning_route TEXT NOT NULL,
  -- 按学习顺序排列的 topicId JSON 数组，应用校验全量覆盖且无重复。
  word_order TEXT NOT NULL CHECK (json_valid(word_order)),
  -- 首次成功保存路线的时间，重新规划时保留。
  created_at TEXT NOT NULL,
  -- 最近一次成功更新词书资料和路线的时间。
  updated_at TEXT NOT NULL
) STRICT;

-- 用户学习档案：每个用户一条，保存当前选书及每日学习计划。
CREATE TABLE IF NOT EXISTS user_agent_profile (
  -- 助手代理核验得到的用户 ID，主键。
  user_id INTEGER PRIMARY KEY,
  -- 当前选择的词书 ID。
  book_id INTEGER NOT NULL CHECK (book_id > 0),
  -- 选书时保存的目录简介；没有共享词书记录时作为简介回退值。
  book_introduction TEXT,
  -- 兼容旧库保留的用户路线概要，当前业务停止读写；改读 agent_book。
  learning_route TEXT,
  -- 兼容旧库保留的用户 topicId 排序 JSON，当前业务停止读写；改读 agent_book。
  word_order TEXT,
  -- 选书版本，更换词书时递增，用于拒绝旧页面的过期请求。
  book_revision INTEGER NOT NULL DEFAULT 1,
  -- 每批新学单词数量，切换词书时沿用；0 表示不创建新词批次。
  daily_new INTEGER NOT NULL DEFAULT 10 CHECK (daily_new >= 0),
  -- 每批复习计划数量；优先选择北京时间今天之前更新的已学词。
  daily_review INTEGER NOT NULL DEFAULT 5 CHECK (daily_review >= 0),
  -- 最近完成单词学习的日期，按 Asia/Shanghai 时区记录 YYYY-MM-DD。
  last_learning_date TEXT,
  -- 用户学习档案首次创建时间。
  created_at TEXT NOT NULL,
  -- 最近一次选书、修改计划或完成单词学习的更新时间。
  updated_at TEXT NOT NULL
) STRICT;

-- 用户逐词学习记录和缓存，按用户、词书、topicId 隔离。
CREATE TABLE IF NOT EXISTS user_agent_word_learning (
  -- 记录所属用户 ID，联合主键之一。
  user_id INTEGER NOT NULL,
  -- 记录所属词书 ID，联合主键之一。
  book_id INTEGER NOT NULL,
  -- 单词 topicId，联合主键之一。
  topic_id INTEGER NOT NULL,
  -- 单词拼写，来自有效的单词资料。
  word TEXT NOT NULL,
  -- 完成整词学习的累计次数；大于 0 的单词会从新词批次中排除。
  learning_count INTEGER NOT NULL DEFAULT 0 CHECK (learning_count >= 0),
  -- 累计错误次数，包括拼写、听写、复习填空错误及翻译 pattern_only / incorrect 结果。
  error_count INTEGER NOT NULL DEFAULT 0 CHECK (error_count >= 0),
  -- 单词资料 JSON 缓存，包含版本、来源 TopicKey、释义、例句和听力选项等。
  word_details TEXT,
  -- 最近一次通过校验的 AI 教学内容 JSON 缓存，包含版本与 content。
  last_ai_content TEXT,
  -- 首次取得有效单词资料并建立记录的时间。
  created_at TEXT NOT NULL,
  -- 最近一次更新资料、AI 缓存或学习计数的时间。
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, book_id, topic_id)
) STRICT;

-- 固定学习批次：保存选词、资料快照和学习进度，支持刷新与换书后恢复。
CREATE TABLE IF NOT EXISTS user_agent_study_session (
  -- 学习批次 UUID，主键。
  id TEXT PRIMARY KEY,
  -- 批次所属用户 ID。
  user_id INTEGER NOT NULL,
  -- 批次所属词书 ID。
  book_id INTEGER NOT NULL,
  -- 批次状态：preparing（准备）、learning（学习中）、completed（完成）。
  status TEXT NOT NULL,
  -- 完整 StudySession JSON，含固定 topicId 顺序、资料快照、阶段、答案、批改和版本。
  state TEXT NOT NULL,
  -- 批次创建时间。
  created_at TEXT NOT NULL,
  -- 最近一次更新准备资源或学习进度的时间。
  updated_at TEXT NOT NULL
) STRICT;

-- 每个用户在同一本词书下最多保留一个未完成批次。
CREATE UNIQUE INDEX IF NOT EXISTS active_study_session
  ON user_agent_study_session(user_id, book_id)
  WHERE status <> 'completed';

-- 学习动作提交回执：防止重试导致重复批改、重复计数或覆盖新进度。
CREATE TABLE IF NOT EXISTS user_agent_study_action (
  -- 动作所属学习批次 UUID，联合主键之一。
  session_id TEXT NOT NULL,
  -- 客户端生成的提交 UUID，联合主键之一；同一次重试保持不变。
  action_id TEXT NOT NULL,
  -- 原始动作请求 JSON，同一提交标识再次调用时须与已存请求完全一致。
  request_json TEXT NOT NULL,
  -- 回执状态：pending（批改中）、complete（成功）、failed（失败或中断）。
  status TEXT NOT NULL,
  -- 成功后的会话状态 JSON；省略不可变 words 资料，重放时从当前会话补齐。
  result_json TEXT,
  PRIMARY KEY (session_id, action_id)
) STRICT;

-- 完成批次的学习记录与小结；事实数据冻结，评价和建议分别生成并更新。
CREATE TABLE IF NOT EXISTS user_agent_learning_record (
  -- SQLite 自动分配的整数主键，也用于历史评价的稳定排序。
  id INTEGER PRIMARY KEY,
  -- 已完成的学习批次 UUID，唯一约束确保同一批次只创建一份记录。
  session_id TEXT NOT NULL UNIQUE,
  -- 记录所属用户 ID。
  user_id INTEGER NOT NULL,
  -- 本批学习的词书 ID。
  book_id INTEGER NOT NULL,
  -- 本批新学单词 topicId JSON 数组。
  new_topic_ids TEXT NOT NULL CHECK (json_valid(new_topic_ids)),
  -- 小结预留的复习 topicId JSON 数组；当前小结只统计新词，保存空数组。
  review_topic_ids TEXT NOT NULL CHECK (json_valid(review_topic_ids)),
  -- AI 学习评分，0–100；评价生成成功前为空。
  score INTEGER CHECK (score BETWEEN 0 AND 100),
  -- AI 学习评价文本，与评分一起保存，生成成功前为空。
  evaluation TEXT,
  -- 完整学习小结 JSON，包含冻结事实、错误证据和评价／建议的内容及状态。
  summary_content TEXT NOT NULL CHECK (json_valid(summary_content)),
  -- 评价生成状态：idle（待生成）、generating（生成中）、ready（成功）、failed（失败）。
  assessment_status TEXT NOT NULL DEFAULT 'idle' CHECK (assessment_status IN ('idle', 'generating', 'ready', 'failed')),
  -- 最近一次评价生成失败的提示，重新生成或成功后清空。
  assessment_error TEXT,
  -- 当前评价生成尝试的 UUID，防止过期任务覆盖新结果，任务结束后清空。
  assessment_attempt_id TEXT,
  -- 建议生成状态，与评价独立：idle / generating / ready / failed。
  suggestions_status TEXT NOT NULL DEFAULT 'idle' CHECK (suggestions_status IN ('idle', 'generating', 'ready', 'failed')),
  -- 最近一次建议生成失败的提示，重新生成或成功后清空。
  suggestions_error TEXT,
  -- 当前建议生成尝试的 UUID，防止过期任务覆盖新结果，任务结束后清空。
  suggestions_attempt_id TEXT,
  -- 本批学习实际完成时间，创建记录时冻结，不随 AI 生成时间改变。
  completed_at TEXT NOT NULL,
  -- 学习记录创建时间。
  created_at TEXT NOT NULL,
  -- 最近一次更新评价、建议或生成状态的时间。
  updated_at TEXT NOT NULL
) STRICT;

-- 支持按用户和词书分页读取历史小结，以完成时间和批次 ID 倒序排列。
CREATE INDEX IF NOT EXISTS learning_record_history
  ON user_agent_learning_record(user_id, book_id, completed_at DESC, session_id DESC);

-- 支持检索同一用户已有成功评价，供新小结参考最近三次表现。
CREATE INDEX IF NOT EXISTS learning_record_assessment
  ON user_agent_learning_record(user_id, assessment_status, completed_at DESC, id DESC);
