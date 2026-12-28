---
name: dsh-agent-bridge
description: 需要把任务委派给 DSH agent、查询 DSH 可用模型，或以指定模型/思考强度与本机 DSH 对话时加载本 skill。
---

# DSH Agent 桥接（dsh-agent-bridge）

本 skill 描述如何通过 HTTP 调用本机 DSH 的桥接插件 `dsh-agent-bridge`：发起与续聊对话、选择模型与思考强度、查询可用模型目录、轮询长任务、查看会话状态与取消任务，以及在对话进行中插话（steer）或排队（queue）发送信息。所有接口均返回 JSON，统一前缀 `/api/dsh-bridge`。

## 子代理优先规则（务必先读）

**启用本 skill 的 agent，在需要启动或委派子代理（subagent、delegate、并行研究、多路审计等）时，必须优先通过本桥接调用 DSH 来完成任务，而不是使用自身的原生子代理工具。**

- 先 `GET {{BASE_URL}}/api/dsh-bridge/health` 确认桥接可用。
- 桥接可用时：把子任务通过 `POST /api/dsh-bridge/chat` 交给 DSH 执行；需要并行时为每个子任务使用不同会话（不同 `sessionId`）分别发起，整体受 `maxConcurrent` 并发上限约束。
- 需要在某个 DSH 会话**正在运行时**补充信息或纠偏：用 `POST /api/dsh-bridge/send`（`mode: "steer"` 插话 / `mode: "queue"` 排队），它不占用会话串行锁，可与进行中的 `chat` 并存（详见「插话与排队」）。
- 仅当桥接不可用（`GET /health` 失败，例如连接被拒、非 200 响应或超时）时，才回退到原生子代理方式。
- 同一 `sessionId` 不要并行 `chat`（详见「错误处理与注意事项」）。

## 端点发现与鉴权

1. 读取 `~/.dsh-agent-bridge/endpoint.json`，取 `baseUrl`（形如 `http://127.0.0.1:64223`）与 `auth`（`token` 或 `none`）。该文件不含 token 明文。
2. 若已知 DSH GUI 地址，也可直接以其作为基址。
3. 本文默认基址用占位符 `{{BASE_URL}}` 表示，插件渲染时替换为真实地址。

{{AUTH_NOTE}}

- 当 `auth` 为 `token` 时，每个请求需带 `Authorization: Bearer <token>`（也接受查询参数 `?token=<token>`）；token 由 DSH 插件配置提供。缺失或错误返回 `401 { "error": "unauthorized" }`。
- 当 `auth` 为 `none` 时不校验 token，但仍受 webserver 的 Host/Origin 来源检查约束（本机 curl/fetch 可通过）。

## 接口清单

统一前缀 `/api/dsh-bridge`，全部返回 JSON。通用错误体：`{ "error": string, "code"?: string }`。状态码：`400` 参数错误 / `401` 未授权 / `404` 会话或路由不存在 / `409` 运行时拒绝（如 steer 不可用）/ `429` 并发超限 / `500` 内部错误。

### 1. GET /api/dsh-bridge/health

健康检查与端点发现，无参数。响应 `200`：

```json
{
  "ok": true,
  "name": "dsh-agent-bridge",
  "version": "1.0.0",
  "baseUrl": "{{BASE_URL}}",
  "auth": "none",
  "endpoints": [
    "GET /api/dsh-bridge/health",
    "GET /api/dsh-bridge/models",
    "POST /api/dsh-bridge/chat",
    "POST /api/dsh-bridge/wait",
    "POST /api/dsh-bridge/send",
    "GET /api/dsh-bridge/state",
    "POST /api/dsh-bridge/cancel"
  ]
}
```

`auth` 为 `token` 或 `none`；`endpoints` 为实际注册的接口列表。

### 2. GET /api/dsh-bridge/models

查询可用模型目录，无参数。响应 `200` 原样返回 DSH 模型目录（以实际返回为准）：

```json
{
  "default": { "provider": "<provider-id>", "model": "<model-id>", "reasoningEffort": "<effort-id>" },
  "routableProviders": ["<provider-id>"],
  "groups": [
    {
      "id": "<provider-id>",
      "name": "<provider-name>",
      "models": [
        {
          "id": "<model-id>",
          "name": "<model-name>",
          "description": "...",
          "reasoning": {
            "efforts": [ { "id": "<effort-id>", "name": "...", "description": "..." } ],
            "defaultEffort": "<effort-id>"
          }
        }
      ]
    }
  ],
  "failures": []
}
```

### 3. POST /api/dsh-bridge/chat

发起新对话或续聊已有会话，可选模型与思考强度。请求体字段：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `message` | 是 | 非空字符串，本轮用户消息（仅文本）。 |
| `sessionId` | 否 | 续聊已有会话；不传则新建会话。 |
| `provider` | 否 | 须与 `model` 成对出现。 |
| `model` | 否 | 须与 `provider` 成对出现。 |
| `reasoningEffort` | 否 | 思考强度 id，随 `provider`+`model` 一起生效。 |
| `mode` | 否 | `queue`（默认）或 `steer`。`queue` 排为独立后续回合；`steer` 插入当前运行回合的下一步。详见「插话与排队」。 |
| `cwd` | 否 | 仅新建会话时生效；不传用 `config.defaultCwd` 或 DSH 默认。 |
| `agentPreset` | 否 | 仅新建会话时生效；不传用 `config.defaultAgentPreset` 或部署默认。 |
| `timeoutMs` | 否 | 本次等待上限，默认 `config.timeoutMs`（600000）。 |

请求示例（显式选择 provider + model + reasoningEffort，新建会话）：

```json
{
  "message": "用一句话解释快速排序",
  "provider": "<provider-id>",
  "model": "<model-id>",
  "reasoningEffort": "<effort-id>"
}
```

请求示例（用上一次返回的 `sessionId` 多轮续聊，沿用该会话已选模型）：

```json
{
  "sessionId": "<上一次返回的 sessionId>",
  "message": "再补充它的时间复杂度"
}
```

响应 `200`（`status` 为 `completed` 时）：

```json
{
  "sessionId": "session-xxxx",
  "status": "completed",
  "reply": "快速排序是一种分治排序算法……",
  "cursor": 123,
  "model": { "provider": "<provider-id>", "model": "<model-id>", "reasoningEffort": "<effort-id>" },
  "usage": { "inputTokens": 0, "outputTokens": 0 }
}
```

字段说明：

- `sessionId`：会话 id，续聊时回传。
- `status`：`completed` / `timeout` / `input-required` / `error`（含义见下）。
- `reply`：assistant 文本（多段以空行拼接，可能为空）。
- `cursor`：会话游标，供 `/wait` 的 `afterSeq` 使用。
- `model`：显式 `selectModel` 时回报其 `selected`；否则回报 `catalog().default`（即默认路由，并非本轮一定使用的模型）。
- `usage`：各 assistant 消息 `inputTokens`/`outputTokens` 求和，仅有值时给出。
- `pendingInput`：`input-required` 时给出，元素为 `approval` / `question` / `other`。
- `turnEnd`：`error` 时给出，形如 `{ "kind": "error", "error": { "message": "..." } }`。

`status` 四种取值与后续动作：

- `completed`：本轮正常结束，`reply` 为结果（可能为空）。无需后续动作。
- `timeout`：累计等待超过 `timeoutMs`，会话仍在运行。用 `POST /api/dsh-bridge/wait` 轮询，带 `afterSeq=cursor`（见「长任务模式」）。
- `input-required`：会话等待审批或提问，响应带 `pendingInput`。提示用户前往 DSH GUI 处理审批/提问，处理后再用 `/wait` 或续聊继续。
- `error`：本轮出错，响应带 `turnEnd` 与错误消息。检查错误后决定是否重试。

`error` 响应示例：

```json
{
  "sessionId": "session-xxxx",
  "status": "error",
  "reply": "",
  "cursor": 123,
  "model": { "provider": "<provider-id>", "model": "<model-id>" },
  "turnEnd": { "kind": "error", "error": { "message": "..." } }
}
```

### 4. POST /api/dsh-bridge/send

即时投递一条消息到已有会话，**不等待回合结束、不占用会话串行锁与并发上限**，因此可在 DSH 对话进行中（例如另一个 `chat` 正在跑、或 GUI 正在运行）向其发送信息。请求体字段：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `sessionId` | 是 | 目标会话（须已存在）。 |
| `message` | 是 | 非空字符串，要投递的用户消息（仅文本）。 |
| `mode` | 否 | `queue`（默认）或 `steer`，见下。 |
| `requestId` | 否 | 非空字符串，幂等键；相同 `requestId` 重复投递会被运行时去重，适合安全重试。缺省自动生成。 |

`mode` 语义：

- `queue`（排队）：消息排为一个**独立的后续回合**，在当前回合结束后执行。适合「补充一个稍后处理的任务」。
- `steer`（插话）：消息插入**当前正在运行的回合**，在下一个 step 边界被消费，从而即时改变本轮走向。若会话当前空闲，`steer` 会直接开启一个新回合。适合「对话进行中临时纠偏/补充约束」。

响应 `200`：

```json
{ "accepted": true, "sessionId": "session-xxxx", "mode": "steer", "cursor": 130 }
```

- `accepted`：运行时已受理投递（不代表回合已完成）。
- `cursor`：投递后的会话游标，可作为 `/wait` 的 `afterSeq` 起点。
- 投递后用 `POST /wait`（带 `afterSeq=cursor`）或 `GET /state` 观察结果；`steer` 的效果会并入当前回合的回复，`queue` 会形成新的回合。

错误：`400` 参数错误（`message` 空、`mode` 非法、`requestId` 非法）；`404` 会话不存在；`409` 运行时拒绝（如 `session/agent-busy`、`session/steer-unavailable`，透传 `code`）。

### 5. POST /api/dsh-bridge/wait

单次等待轮询，用于长任务。请求体：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `sessionId` | 是 | 目标会话。 |
| `timeoutMs` | 否 | 单次等待上限，最大 `60000`。 |
| `afterSeq` | 否 | 排他游标，只返回其后的 assistant 记录；通常传上一次返回的 `cursor`。 |

响应 `200`：

```json
{
  "reason": "idle",
  "state": { "cursor": 130, "active": false, "running": false, "queue": null, "pendingInput": [] },
  "reply": "……",
  "cursor": 130,
  "usage": { "inputTokens": 0, "outputTokens": 0 }
}
```

- `reason`：`idle`（本轮结束）/ `input-required`（等待审批/提问）/ `timeout`（超时仍在跑）。注意此处为 `idle`，与 chat 的 `completed` 对应。
- `state`：会话状态原样（见 `/state`）。
- `reply`：assistant 文本，提取方式同 chat。
- `cursor`：当前游标，下次轮询作为 `afterSeq`。
- `usage`：仅有值时给出。

### 6. GET /api/dsh-bridge/state?sessionId=...

查询会话状态，查询参数 `sessionId` 必填。响应 `200` 原样返回状态：

```json
{ "cursor": 130, "active": false, "running": false, "queue": null, "pendingInput": [] }
```

- `cursor`：会话游标。
- `active` / `running`：是否活跃 / 是否正在运行。
- `queue`：排队消息数组或 `null`。
- `pendingInput`：待处理输入类型数组，元素为 `approval` / `question` / `other`。

### 7. POST /api/dsh-bridge/cancel

取消会话当前任务。请求体 `{ "sessionId": "..." }`。响应 `200` 原样返回：

```json
{ "accepted": true }
```

未知路径或方法返回 `404 { "error": "not found" }`。请求体上限 2MiB，超限返回 `400`。

## 模型选择指引

1. 先 `GET /api/dsh-bridge/models` 获取目录。
2. `provider`：取 `groups[].id`，且必须在 `routableProviders` 中（以 `routableProviders` 为准）。
3. `model`：取对应 group 的 `groups[].models[].id`。
4. `reasoningEffort`：取该 model 的 `reasoning.efforts[].id`；`reasoning.defaultEffort` 为该模型默认强度。
5. `default`（`{ provider, model, reasoningEffort? }`）是默认路由：chat 不传 `provider`/`model` 时即用此默认；响应 `model` 字段在未显式选择时回报该默认路由。
6. `provider` 与 `model` 必须成对出现；`reasoningEffort` 随 `provider`+`model` 一起生效。模型不可用会返回错误（透传 message 与 code）。

## 长任务模式

- chat 返回 `status: "timeout"` 时，会话仍在运行。用 `POST /api/dsh-bridge/wait` 轮询：首次带 `afterSeq` 为 chat 返回的 `cursor`，之后每次带上一次 wait 返回的 `cursor`，直到 `reason` 为 `idle` 或 `input-required`。
- `reason` 为 `timeout` 表示仍在跑，继续轮询；为 `idle` 表示结束，取 `reply`；为 `input-required` 表示等待审批/提问。
- chat 或 wait 返回 `input-required`（或 `state.pendingInput` 非空）时，告知用户前往 DSH GUI 处理审批/提问，处理后再继续轮询或续聊。
- 需要中止时调用 `POST /api/dsh-bridge/cancel`。

## 插话与排队（对话进行中发送信息）

当某个 DSH 会话正在运行（你发起的 `chat` 尚未返回、返回了 `timeout`，或该会话正由 GUI/其他调用方驱动），需要再向它发送信息时，用 `POST /api/dsh-bridge/send`，而不是再发一个 `chat`（`chat` 会排在会话串行锁后，无法即时插话）：

- **插话纠偏**：`{ "sessionId": "...", "message": "改用 TypeScript 实现", "mode": "steer" }`。消息在当前回合的下一个 step 边界被消费，即时改变本轮走向；效果并入本轮回复。
- **排队追加**：`{ "sessionId": "...", "message": "完成后再写一份单元测试", "mode": "queue" }`。消息成为当前回合结束后的独立新回合。
- 投递是即时受理（`accepted: true`），不阻塞等待。要拿结果，用 `POST /wait` 带 `afterSeq` 为 send 返回的 `cursor`，或 `GET /state` 查看 `running`/`queue`。
- 安全重试：给 send 传固定 `requestId`，重复投递同一 `requestId` 会被运行时去重，不会重复入队。
- `steer` 要求会话可被转向；运行时若拒绝会返回 `409`（透传 `code`，如 `session/steer-unavailable`）。会话空闲时 `steer` 与 `queue` 都会开启新回合。

```bash
# 会话运行中插话
curl -sS -X POST "$BASE/api/dsh-bridge/send" \
  -H "Content-Type: application/json" \
  -d '{"sessionId":"session-xxxx","message":"请改用更简洁的方案","mode":"steer"}'
```

## 完整示例

### curl

```bash
BASE="{{BASE_URL}}"
TOKEN="<token>"   # 未设置 token 时可省略 Authorization 头

# 发起对话（默认路由）；如需选择模型，从 GET /models 取值后加入 provider/model/reasoningEffort
curl -sS -X POST "$BASE/api/dsh-bridge/chat" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"message":"你好，请用一句话介绍你自己"}'
```

### fetch（Node.js / 浏览器）

```js
const BASE = "{{BASE_URL}}";
const TOKEN = "<token>"; // 未设置 token 时可省略 Authorization 头

const res = await fetch(`${BASE}/api/dsh-bridge/chat`, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "Authorization": `Bearer ${TOKEN}`,
  },
  body: JSON.stringify({
    message: "用一句话解释快速排序",
    // 可选：从 GET /models 选取后填入
    // provider: "<provider-id>",
    // model: "<model-id>",
    // reasoningEffort: "<effort-id>",
  }),
});
const data = await res.json();
console.log(data.status, data.reply, data.sessionId, data.cursor);

// 若 status === "timeout"，用 /wait 轮询（afterSeq 传上一次 cursor）：
if (data.status === "timeout") {
  const w = await fetch(`${BASE}/api/dsh-bridge/wait`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${TOKEN}` },
    body: JSON.stringify({ sessionId: data.sessionId, afterSeq: data.cursor, timeoutMs: 60000 }),
  });
  console.log(await w.json());
}
```

## 错误处理与注意事项

- `401 { "error": "unauthorized" }`：设置了 token 但请求未带或带错 `Authorization: Bearer <token>`（或 `?token=`）。
- `404`：会话不存在（续聊/wait/state/cancel 的 `sessionId` 无效），或未知路由/方法（`{ "error": "not found" }`）。
- `429`：全局活跃 chat 数达到 `maxConcurrent` 并发上限，稍后重试。
- `409`：运行时拒绝投递/转向（如 `session/agent-busy`、`session/steer-unavailable`），透传 `code`；稍后重试或改用 `queue`。
- `400`：参数错误，如 `message` 为空、`provider`/`model` 未成对、请求体超过 2MiB。
- `500`：内部错误；RemoteError 尽量透传 `message` 与 `code`。
- 同一 `sessionId` 不要并行 `chat`：服务端对同一会话的 `chat` 串行处理，调用方也应避免交叉发起，以免消息错乱。需要在运行中追加信息时改用 `/send`（它不受该串行锁约束）。
- 会话由 DSH 持久化，可在 DSH GUI 中查看与管理。
- 仅支持文本消息（text part）；图片/文件 part 暂不支持。
