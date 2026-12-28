# Agent 桥接（dsh-agent-bridge）

## 功能概述

本插件在 DSH 本机 Web 服务器上注册一组匿名 HTTP 接口（前缀 `/api/dsh-bridge`），让外部编码代理（Codex、Claude Code 等）直接驱动 DSH 会话：

- 发起对话（新建会话或续聊已有会话），可选指定模型与思考强度；
- 查询 DSH 当前可用的模型目录（原样透传 `modelController.catalog()`）；
- 在对话进行中即时投递信息：`/send` 支持 `steer`（插话，插入当前运行回合）与 `queue`（排队，独立后续回合），不占会话串行锁；
- 轮询长任务进度、查询会话状态、取消正在运行的回合；
- 自动注册 runtime skill `dsh-agent-bridge`，DSH 内的 agent 可直接加载调用方法；
- 在 `~/.dsh-agent-bridge/` 写出端点发现文件 `endpoint.json` 与渲染后的 `SKILL.md`（含真实 baseUrl），供外部 agent 直接取用。

所有会话由 DSH 持久化，可在 DSH GUI 中查看与管理。

## 端点发现

- 读取 `~/.dsh-agent-bridge/endpoint.json`：`{ baseUrl, prefix, auth, updatedAt }`（不含 token 明文）；
- 或直接使用已知的 DSH GUI 地址，如 `http://127.0.0.1:64223`。

## HTTP 接口

全部请求与响应均为 JSON。`config.token` 非空时，所有接口要求 `Authorization: Bearer <token>`（也接受 `?token=<token>` 查询参数），否则返回 401。

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/dsh-bridge/health` | 健康检查：`{ ok, name, version, baseUrl, auth, endpoints }` |
| `GET /api/dsh-bridge/models` | 原样返回模型目录 `catalog()` |
| `POST /api/dsh-bridge/chat` | 发起/续聊对话，等待回合结束或超时 |
| `POST /api/dsh-bridge/wait` | 单次等待：`{ sessionId, timeoutMs?, afterSeq? }`，`timeoutMs` 上限 60000 |
| `POST /api/dsh-bridge/send` | 即时投递：`{ sessionId, message, mode?, requestId? }`，`mode` 为 `queue`/`steer`，不等待、不占会话锁 |
| `GET /api/dsh-bridge/state?sessionId=...` | 原样返回会话状态 |
| `POST /api/dsh-bridge/cancel` | `{ sessionId }`，取消当前回合 |

未知路径或方法返回 404 `{ "error": "not found" }`。请求体上限 2 MiB，超限或非法 JSON 返回 400。

### chat 请求体

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `message` | 是 | 非空字符串，用户消息文本 |
| `sessionId` | 否 | 续聊已有会话；缺省新建会话 |
| `provider` | 否 | 须与 `model` 成对出现 |
| `model` | 否 | 须与 `provider` 成对出现 |
| `reasoningEffort` | 否 | 思考强度 id，随 `provider`+`model` 一起生效 |
| `mode` | 否 | `queue`（默认）或 `steer`；`queue` 排为独立后续回合，`steer` 插入当前运行回合的下一步 |
| `cwd` | 否 | 仅新建会话时生效；缺省用 `defaultCwd` 或 DSH 默认工作区 |
| `agentPreset` | 否 | 仅新建会话时生效；缺省用 `defaultAgentPreset` 或部署默认 preset |
| `timeoutMs` | 否 | 本次等待上限（毫秒），默认 `config.timeoutMs` |

### chat 响应

```json
{
  "sessionId": "...",
  "status": "completed | timeout | input-required | error",
  "reply": "assistant 文本",
  "cursor": 123,
  "model": { "provider": "...", "model": "...", "reasoningEffort": "..." },
  "usage": { "inputTokens": 0, "outputTokens": 0 },
  "pendingInput": ["approval"],
  "turnEnd": { "kind": "error", "error": { "message": "..." } }
}
```

- `status`：`completed` 回合正常结束（`reply` 可为空）；`timeout` 累计等待超时，会话仍在运行，可用 `/wait` 轮询；`input-required` 等待审批/提问（见 `pendingInput`），请到 DSH GUI 处理；`error` 回合以错误结束（见 `turnEnd`）。
- `model`：显式选择模型时为实际选择结果；否则为模型目录的默认路由报告（`catalog().default`），不代表逐回合保证。
- `usage`、`pendingInput`、`turnEnd` 仅在有意义时出现。
- 并发控制：全局活跃 chat 数达到 `maxConcurrent` 时返回 429；同一 `sessionId` 的 chat 串行排队，请勿对同一会话并行发起 chat。

### send（插话 / 排队）

即时向已有会话投递一条消息，绕过会话串行锁、并发上限与回合等待，直接调用 `sessionController.prompt`，因此可在对话进行中（另一个 chat 在跑或 GUI 在运行）发送信息。

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `sessionId` | 是 | 目标会话（须已存在） |
| `message` | 是 | 非空字符串，用户消息文本 |
| `mode` | 否 | `queue`（默认）→ `agent.followup`，独立后续回合；`steer` → `agent.steer`，插入当前运行回合的下一 step 边界（空闲时开新回合） |
| `requestId` | 否 | 非空字符串幂等键；运行时按 `requestId` 去重，缺省自动生成 |

响应 200：`{ accepted: true, sessionId, mode, cursor }`。`accepted` 表示运行时已受理（非回合完成）；`cursor` 为投递后游标，供 `/wait` 的 `afterSeq` 使用。结果用 `/wait` 或 `/state` 观察。错误：400 参数错误 / 404 会话不存在 / 409 运行时拒绝（`session/agent-busy`、`session/steer-unavailable`，透传 code）。

### 错误响应

通用格式 `{ "error": string, "code"?: string }`。状态码：400 参数错误 / 401 未授权 / 404 会话或路由不存在 / 409 运行时拒绝（如 steer 不可用）/ 429 并发超限 / 500 内部错误。运行时 RemoteError 的 message 与 code 尽量透传。

## 配置项

| 键 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `token` | string | `''` | 非空时启用 Bearer 鉴权；空则不校验（仍受 webserver 来源检查约束） |
| `timeoutMs` | 正整数 | `600000` | chat 总等待上限（毫秒） |
| `waitSliceMs` | 正整数（≤60000） | `25000` | 单轮 wait 切片时长（毫秒） |
| `maxConcurrent` | 正整数 | `4` | 全局活跃 chat 上限 |
| `defaultCwd` | string，可选 | 无 | 新建会话默认工作目录；不传用 DSH 默认 |
| `defaultAgentPreset` | string，可选 | 无 | 新建会话默认 agent preset；不传用部署默认 |

非法配置值会在插件激活时抛错。未知键忽略。

## 安全说明

- DSH Web 服务器默认仅监听本机回环地址，接口不暴露到局域网/公网；webserver 自身的 Host/Origin 来源检查仍然生效。
- `token` 为可选共享密钥，设置后所有接口（含 health）都要求携带；`endpoint.json` 与日志中不写 token 明文。
- 接口以 `auth:'anonymous'` 注册（免 cookie 凭证），任何能访问本机端口的进程都可调用；在多用户机器上建议设置 token。
- 通过桥接创建的会话与 GUI 会话权限一致，可读写对应工作目录，请仅委派可信任务。

## 限制

- 仅支持文本消息（`text` part）；图片/文件等其他 content part 暂不支持。
- chat 的 `reply` 只汇总 assistant 的文本块，不含推理（reasoning）内容。
- 会话由 DSH 持久化，可在 GUI 中查看；桥接不提供删除会话的接口。
- `input-required`（审批/提问）无法经 HTTP 应答，需到 DSH GUI 处理。
