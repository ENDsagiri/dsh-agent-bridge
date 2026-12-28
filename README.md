# dsh-agent-bridge

让 Codex、Claude Code 等外部编码代理通过 HTTP 直接调用本机 DSH（DeepSeek Harness）进行对话的桥接插件。支持选择模型与思考强度、查询可用模型目录、多轮续聊、长任务轮询、会话状态查询与取消，以及在对话进行中插话（steer）或排队（queue）发送信息。配套 skill 记录调用方法，并要求启用该 skill 的 agent 在需要委派子代理时优先通过本桥接调用 DSH。

- 纯 ESM JavaScript，零第三方依赖，零构建步骤。
- 所有接口均为 JSON，统一前缀 `/api/dsh-bridge`。
- 默认仅本机回环监听，token 可选。

## 安装

将本目录作为插件包安装到当前 DSH profile：

- 在 DSH 插件页选择本目录安装；或
- 用 `plugin_manager` 的 `install_bundle` 指向本目录（`C:\path\to\dsh-agent-bridge`）。

安装并激活后，插件会：

1. 在 webserver 上注册 `/api/dsh-bridge` 前缀路由。
2. 写入发现文件 `~/.dsh-agent-bridge/endpoint.json`（含 `baseUrl`、`prefix`、`auth`、`updatedAt`，不含 token 明文）。
3. 若存在 skills 服务，自动注册 runtime skill `dsh-agent-bridge`，并把渲染后的完整 SKILL.md 写到 `~/.dsh-agent-bridge/SKILL.md`。

## 配置项

配置为普通对象，未知键忽略；配置可为 `undefined`，按 `{}` 处理。非法值会使插件加载失败。

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `token` | string | `''`（空） | 非空时要求 `Authorization: Bearer <token>`（也接受 `?token=<token>`）；为空则不校验。 |
| `timeoutMs` | 正整数 | `600000` | chat 总等待上限（毫秒）。 |
| `waitSliceMs` | 正整数 | `25000` | 单轮 wait 切片（毫秒），≤ `60000`。 |
| `maxConcurrent` | 正整数 | `4` | 全局活跃 chat 并发上限，超限返回 `429`。 |
| `defaultCwd` | string | 无（可选） | 新建会话默认工作目录；不传用 DSH 默认。 |
| `defaultAgentPreset` | string | 无（可选） | 新建会话默认 agent preset；不传用部署默认。 |

## 接口速览

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/dsh-bridge/health` | 健康检查与端点发现。 |
| GET | `/api/dsh-bridge/models` | 查询可用模型目录（原样返回 DSH 模型目录）。 |
| POST | `/api/dsh-bridge/chat` | 发起/续聊对话，可选模型与思考强度。 |
| POST | `/api/dsh-bridge/wait` | 单次等待轮询（长任务），`timeoutMs` 上限 `60000`。 |
| POST | `/api/dsh-bridge/send` | 即时投递消息（`mode: queue\|steer`），不等待、不占会话锁，可在对话进行中插话/排队。 |
| GET | `/api/dsh-bridge/state?sessionId=...` | 查询会话状态。 |
| POST | `/api/dsh-bridge/cancel` | 取消会话当前任务。 |

通用错误体 `{ "error": string, "code"?: string }`；状态码 `400` 参数错误 / `401` 未授权 / `404` 会话或路由不存在 / `409` 运行时拒绝（如 steer 不可用）/ `429` 并发超限 / `500` 内部错误。未知路径/方法返回 `404 { "error": "not found" }`；请求体上限 2MiB，超限 `400`。接口参数与响应示例详见 SKILL.md。

## skill 启用方式

- **DSH 内**：插件自动注册 runtime skill，名为 `dsh-agent-bridge`，agent 可直接加载。
- **Claude Code**：复制 `skills/dsh-agent-bridge/SKILL.md` 到 `~/.claude/skills/dsh-agent-bridge/SKILL.md`（或项目 `.claude/skills/dsh-agent-bridge/SKILL.md`）。
- **Codex**：在 `AGENTS.md` 中引用该 SKILL.md，或复制到 `~/.codex/skills/dsh-agent-bridge/SKILL.md`。
- **渲染版副本**：位于 `~/.dsh-agent-bridge/SKILL.md`，含真实 `baseUrl`（占位符已替换），外部 agent 可直接取用。

注意：包内模板 `skills/dsh-agent-bridge/SKILL.md` 含 `{{BASE_URL}}` 与 `{{AUTH_NOTE}}` 占位符。复制到外部使用前，建议改用渲染版副本 `~/.dsh-agent-bridge/SKILL.md`，或手动把占位符替换为真实基址与鉴权说明。

## 安全说明

- 默认仅本机回环监听，`baseUrl` 形如 `http://127.0.0.1:<port>`。
- token 可选：`config.token` 非空时要求 `Authorization: Bearer <token>`（或 `?token=<token>`），否则返回 `401`；为空则不校验。
- 路由以 `auth: 'anonymous'` 注册，免 cookie 凭证，但 webserver 自身的 Host/Origin 来源检查仍生效（本机 curl/fetch 可通过）。
- 发现文件 `endpoint.json` 不写 token 明文。

## 限制

- 仅支持文本消息（text part）；图片/文件 part 暂不支持。
- 会话由 DSH 持久化，可在 DSH GUI 中查看与管理。
- 同一 `sessionId` 的 `chat` 串行处理，勿并行 `chat`；运行中追加信息请用 `/send`（不受该锁约束）。
- 并发受 `maxConcurrent` 限制，超限返回 `429`。
- 请求体上限 2MiB；`/wait` 的 `timeoutMs` 上限 `60000`。
