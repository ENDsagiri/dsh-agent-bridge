// dsh-agent-bridge: HTTP bridge letting external coding agents (Codex, Claude
// Code, ...) drive DSH conversations with model and reasoning-effort selection.
// Pure ESM, zero third-party dependencies; runtime services are reached only
// through the injected ctx objects.

import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

export const inject = ['webServer', 'sessionController', 'modelController']

const NAME = 'dsh-agent-bridge'
const VERSION = '1.0.0'
const PREFIX = '/api/dsh-bridge'
const BODY_LIMIT_BYTES = 2 * 1024 * 1024
const WAIT_MAX_MESSAGES = 200
const SKILL_DESCRIPTION_FALLBACK =
  '通过 HTTP 桥接调用本机 DSH：委派任务给 DSH agent、查询可用模型、以指定模型与思考强度进行对话。'

// ---------------------------------------------------------------------------
// Config: plain object with hand-written validation. Invalid values throw so
// the plugin fiber fails at activation. Unknown keys are ignored.
// ---------------------------------------------------------------------------

function positiveInt(value, fallback, key) {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${NAME}: config.${key} must be a positive integer`)
  }
  return value
}

function optionalString(value, key) {
  if (value === undefined) return undefined
  if (typeof value !== 'string') {
    throw new Error(`${NAME}: config.${key} must be a string`)
  }
  return value
}

function parseConfig(raw) {
  const config = raw ?? {}
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    throw new Error(`${NAME}: config must be an object`)
  }
  const token = config.token ?? ''
  if (typeof token !== 'string') {
    throw new Error(`${NAME}: config.token must be a string`)
  }
  const timeoutMs = positiveInt(config.timeoutMs, 600000, 'timeoutMs')
  const waitSliceMs = positiveInt(config.waitSliceMs, 25000, 'waitSliceMs')
  if (waitSliceMs > 60000) {
    throw new Error(`${NAME}: config.waitSliceMs must be <= 60000`)
  }
  const maxConcurrent = positiveInt(config.maxConcurrent, 4, 'maxConcurrent')
  const defaultCwd = optionalString(config.defaultCwd, 'defaultCwd')
  const defaultAgentPreset = optionalString(config.defaultAgentPreset, 'defaultAgentPreset')
  return { token, timeoutMs, waitSliceMs, maxConcurrent, defaultCwd, defaultAgentPreset }
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function httpError(status, message, code) {
  const err = new Error(message)
  err.status = status
  if (code !== undefined && code !== null) err.code = code
  return err
}

// Map RemoteError (and other runtime errors) to HTTP status codes.
function remoteStatus(err) {
  const code = typeof err?.code === 'string' ? err.code : ''
  const message = typeof err?.message === 'string' ? err.message : ''
  if (code === 'session/model-unavailable') return 400
  if (code === 'session/agent-busy' || code === 'session/steer-unavailable') return 409
  if (/not[-_]?found|unknown[-_]?session|no[-_]?such[-_]?session/i.test(code)) return 404
  if (/not found|does not exist|unknown session|no such session/i.test(message)) return 404
  return 500
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return
  const text = JSON.stringify(payload ?? {})
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

// Collect the request body with a hard 2 MiB cap; over-limit rejects with 400.
function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    const fail = (err) => {
      if (!settled) {
        settled = true
        reject(err)
      }
    }
    req.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > BODY_LIMIT_BYTES) {
        // Stop buffering but keep the socket usable for the 400 response.
        fail(httpError(400, 'request body exceeds the 2 MiB limit'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!settled) {
        settled = true
        resolve(Buffer.concat(chunks).toString('utf8'))
      }
    })
    req.on('error', fail)
    req.on('aborted', () => fail(httpError(400, 'request aborted')))
  })
}

async function readJsonBody(req) {
  const raw = await readRawBody(req)
  if (raw.trim() === '') return {}
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw httpError(400, 'request body is not valid JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw httpError(400, 'request body must be a JSON object')
  }
  return parsed
}

function requireSessionId(body) {
  if (typeof body.sessionId !== 'string' || body.sessionId.length === 0) {
    throw httpError(400, 'sessionId is required and must be a non-empty string')
  }
  return body.sessionId
}

// Runtime methods take an AbortSignal as their second argument. Tie it to the
// HTTP response: abort only when the client disconnects before we finish.
function clientSignal(res) {
  const ac = new AbortController()
  res.on('close', () => {
    if (!res.writableEnded) ac.abort()
  })
  return ac.signal
}

// ---------------------------------------------------------------------------
// Assistant output summarization. wait() records are newest-first assistant
// event records; reverse to chronological order, keep assistant/message
// events, join text parts with blank lines, and sum token usage when present.
// ---------------------------------------------------------------------------

function summarizeRecords(records) {
  const messages = []
  let inputTokens = 0
  let outputTokens = 0
  let hasUsage = false
  const ordered = Array.isArray(records) ? [...records].reverse() : []
  for (const record of ordered) {
    const event = record?.event
    if (!event || event.type !== 'assistant/message') continue
    const data = event.data ?? {}
    const content = data.message?.content
    if (Array.isArray(content)) {
      const texts = content
        .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text)
      if (texts.length > 0) messages.push(texts.join('\n\n'))
    }
    const usage = data.usage
    if (usage) {
      hasUsage = true
      inputTokens += usage.inputTokens ?? 0
      outputTokens += usage.outputTokens ?? 0
    }
  }
  return {
    reply: messages.join('\n\n'),
    usage: hasUsage ? { inputTokens, outputTokens } : undefined,
  }
}

// ---------------------------------------------------------------------------
// SKILL.md template handling: split a leading YAML frontmatter block, parse
// simple single-line key: value pairs, and render the placeholders.
// ---------------------------------------------------------------------------

function splitFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text)
  if (!match) return { meta: {}, body: text }
  const meta = {}
  for (const line of match[1].split(/\r?\n/)) {
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim()
    let value = line.slice(idx + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1)
    }
    if (key) meta[key] = value
  }
  return { meta, body: text.slice(match[0].length) }
}

// ---------------------------------------------------------------------------
// Plugin entry
// ---------------------------------------------------------------------------

export function apply(ctx, config) {
  const cfg = parseConfig(config)
  const webServer = ctx.webServer
  const sessions = ctx.sessionController
  const models = ctx.modelController
  const baseUrl = webServer.getOrigin()
  const authMode = cfg.token ? 'token' : 'none'
  const discoveryDir = join(homedir(), '.dsh-agent-bridge')

  const logWarn = (message) => {
    ctx.logger?.warn?.(message)
  }

  // Global concurrency counter and per-session promise chains. Chats on the
  // same session queue behind each other; the global gate rejects with 429.
  let activeChats = 0
  const sessionChains = new Map()

  function withSessionLock(sessionId, task) {
    const prev = sessionChains.get(sessionId) ?? Promise.resolve()
    const run = prev.then(() => task())
    // The stored tail never rejects, so one failed chat cannot poison the chain.
    const tail = run.then(
      () => {},
      () => {},
    )
    sessionChains.set(sessionId, tail)
    tail.then(() => {
      if (sessionChains.get(sessionId) === tail) sessionChains.delete(sessionId)
    })
    return run
  }

  // One chat turn, executed while holding the session lock. `mode` selects
  // queue (a separate follow-up turn) or steer (interject into the running turn).
  async function runChatTurn(sessionId, message, timeoutMs, selected, signal, mode) {
    const before = await sessions.state({ sessionId }, signal)
    await sessions.prompt({
      requestId: randomUUID(),
      sessionId,
      mode,
      content: [{ type: 'text', text: message }],
    }, signal)

    // Poll in waitSliceMs slices until the turn settles or the total budget
    // is exhausted. afterSeq stays at the pre-prompt cursor for every slice.
    const startedAt = Date.now()
    let result
    let timedOut = false
    for (;;) {
      // Clamp each slice to the remaining budget so timeoutMs is honored
      // even when it is smaller than waitSliceMs.
      const remaining = Math.max(1, timeoutMs - (Date.now() - startedAt))
      result = await sessions.wait({
        sessionId,
        timeoutMs: Math.min(cfg.waitSliceMs, remaining),
        afterSeq: before.cursor,
        maxMessages: WAIT_MAX_MESSAGES,
      }, signal)
      if (result.reason !== 'timeout') break
      if (Date.now() - startedAt >= timeoutMs) {
        timedOut = true
        break
      }
    }

    const { reply, usage } = summarizeRecords(result.output?.records ?? [])
    const state = result.state ?? {}
    const payload = { sessionId, status: 'completed', reply, cursor: state.cursor }

    if (timedOut) {
      payload.status = 'timeout'
    } else if (result.reason === 'input-required') {
      payload.status = 'input-required'
      payload.pendingInput = state.pendingInput ?? []
    } else if (reply === '') {
      // Idle with no assistant text: look up the latest turn/end event to
      // distinguish a silent completion from a failed turn.
      try {
        const page = await sessions.events({
          address: { kind: 'session', sessionId },
          throughSeq: state.cursor,
          maxMessages: 40,
        }, signal)
        const turnEnd = (page.records ?? [])
          .map((record) => record?.event)
          .find((event) => event?.type === 'turn/end')
        const reason = turnEnd?.data?.reason
        if (reason?.kind === 'error') {
          payload.status = 'error'
          payload.turnEnd = reason
        }
      } catch (err) {
        logWarn(`${NAME}: turn/end lookup failed: ${err?.message ?? err}`)
      }
    }

    // Model report: the explicit selection when present, otherwise the
    // catalog default (a default-routing report, not a per-turn guarantee).
    let model = selected
    if (!model) {
      try {
        model = (await models.catalog())?.default
      } catch {
        // Catalog unavailable: omit the model field rather than fail the chat.
      }
    }
    if (model) payload.model = model
    if (usage) payload.usage = usage
    return payload
  }

  async function handleChat(req, res) {
    const body = await readJsonBody(req)
    const signal = clientSignal(res)

    // a. Parameter validation.
    const message = body.message
    if (typeof message !== 'string' || message.length === 0) {
      throw httpError(400, 'message is required and must be a non-empty string')
    }
    const hasProvider = body.provider !== undefined
    const hasModel = body.model !== undefined
    if (hasProvider !== hasModel) {
      throw httpError(400, 'provider and model must be provided together')
    }
    if (
      hasProvider &&
      (typeof body.provider !== 'string' || body.provider.length === 0 ||
        typeof body.model !== 'string' || body.model.length === 0)
    ) {
      throw httpError(400, 'provider and model must be non-empty strings')
    }
    if (body.reasoningEffort !== undefined && typeof body.reasoningEffort !== 'string') {
      throw httpError(400, 'reasoningEffort must be a string')
    }
    let mode = 'queue'
    if (body.mode !== undefined) {
      if (body.mode !== 'queue' && body.mode !== 'steer') {
        throw httpError(400, "mode must be 'queue' or 'steer'")
      }
      mode = body.mode
    }
    if (body.sessionId !== undefined && (typeof body.sessionId !== 'string' || body.sessionId.length === 0)) {
      throw httpError(400, 'sessionId must be a non-empty string')
    }
    for (const key of ['cwd', 'agentPreset']) {
      if (body[key] !== undefined && typeof body[key] !== 'string') {
        throw httpError(400, `${key} must be a string`)
      }
    }
    let timeoutMs = cfg.timeoutMs
    if (body.timeoutMs !== undefined) {
      if (!Number.isInteger(body.timeoutMs) || body.timeoutMs <= 0) {
        throw httpError(400, 'timeoutMs must be a positive integer')
      }
      timeoutMs = body.timeoutMs
    }

    // b. Resolve the session: create a new one or verify the existing one.
    let sessionId = body.sessionId
    if (sessionId === undefined) {
      const args = {}
      const cwd = body.cwd ?? cfg.defaultCwd
      const agentPreset = body.agentPreset ?? cfg.defaultAgentPreset
      if (cwd !== undefined) args.cwd = cwd
      if (agentPreset !== undefined) args.agentPreset = agentPreset
      const created = await sessions.create(args)
      sessionId = created.sessionId
    } else {
      try {
        await sessions.state({ sessionId }, signal)
      } catch (err) {
        throw httpError(404, err?.message ?? 'session not found', err?.code)
      }
    }

    // c. Optional model selection (failures pass through as 400/404/500).
    let selected
    if (hasProvider) {
      const args = { sessionId, provider: body.provider, model: body.model }
      if (body.reasoningEffort !== undefined) args.reasoningEffort = body.reasoningEffort
      const result = await sessions.selectModel(args)
      selected = result.selected
    }

    // d. Global concurrency gate, then per-session serialization.
    if (activeChats >= cfg.maxConcurrent) {
      throw httpError(429, `too many concurrent chats (limit ${cfg.maxConcurrent})`)
    }
    activeChats += 1
    try {
      const payload = await withSessionLock(sessionId, () =>
        runChatTurn(sessionId, message, timeoutMs, selected, signal, mode),
      )
      sendJson(res, 200, payload)
    } finally {
      activeChats -= 1
    }
  }

  async function handleWait(req, res) {
    const body = await readJsonBody(req)
    const sessionId = requireSessionId(body)
    let timeoutMs = 30000
    if (body.timeoutMs !== undefined) {
      if (!Number.isInteger(body.timeoutMs) || body.timeoutMs <= 0) {
        throw httpError(400, 'timeoutMs must be a positive integer')
      }
      timeoutMs = Math.min(body.timeoutMs, 60000)
    }
    const args = { sessionId, timeoutMs, maxMessages: WAIT_MAX_MESSAGES }
    if (body.afterSeq !== undefined) {
      if (!Number.isInteger(body.afterSeq) || body.afterSeq < 0) {
        throw httpError(400, 'afterSeq must be a non-negative integer')
      }
      args.afterSeq = body.afterSeq
    }
    const result = await sessions.wait(args, clientSignal(res))
    const { reply, usage } = summarizeRecords(result.output?.records ?? [])
    const payload = {
      reason: result.reason,
      state: result.state,
      reply,
      cursor: result.state?.cursor,
    }
    if (usage) payload.usage = usage
    sendJson(res, 200, payload)
  }

  // Fire-and-forget message admission. Deliberately bypasses the session lock,
  // the concurrency gate, and the turn wait so an external agent can interject
  // (steer) into a running turn or queue a follow-up while a chat is in flight.
  // The runtime admits the prompt immediately; the caller polls /wait or /state
  // to observe the result. An optional client requestId makes retries idempotent.
  async function handleSend(req, res) {
    const body = await readJsonBody(req)
    const signal = clientSignal(res)
    const sessionId = requireSessionId(body)
    const message = body.message
    if (typeof message !== 'string' || message.length === 0) {
      throw httpError(400, 'message is required and must be a non-empty string')
    }
    let mode = 'queue'
    if (body.mode !== undefined) {
      if (body.mode !== 'queue' && body.mode !== 'steer') {
        throw httpError(400, "mode must be 'queue' or 'steer'")
      }
      mode = body.mode
    }
    let requestId = randomUUID()
    if (body.requestId !== undefined) {
      if (typeof body.requestId !== 'string' || body.requestId.length === 0) {
        throw httpError(400, 'requestId must be a non-empty string')
      }
      requestId = body.requestId
    }
    await sessions.prompt({
      requestId,
      sessionId,
      mode,
      content: [{ type: 'text', text: message }],
    }, signal)
    const state = await sessions.state({ sessionId }, signal)
    sendJson(res, 200, { accepted: true, sessionId, mode, cursor: state.cursor })
  }

  // Single prefix route; dispatch on method + pathname suffix. The handler
  // catches everything itself: the webserver would turn a thrown error into
  // a bare 400, so all failures are written as JSON here instead.
  async function handler(req, res) {
    try {
      let url
      try {
        url = new URL(req.url ?? '/', baseUrl)
      } catch {
        throw httpError(400, 'invalid request URL')
      }

      // Optional bearer-token auth (query parameter also accepted).
      if (cfg.token) {
        const header = req.headers.authorization ?? ''
        const match = /^Bearer\s+(.+)$/i.exec(header)
        const bearer = match ? match[1] : null
        const queryToken = url.searchParams.get('token')
        if (bearer !== cfg.token && queryToken !== cfg.token) {
          sendJson(res, 401, { error: 'unauthorized' })
          return
        }
      }

      const suffix = url.pathname.startsWith(PREFIX)
        ? url.pathname.slice(PREFIX.length)
        : url.pathname
      const method = req.method ?? 'GET'

      if (method === 'GET' && suffix === '/health') {
        sendJson(res, 200, {
          ok: true,
          name: NAME,
          version: VERSION,
          baseUrl,
          auth: authMode,
          endpoints: [
            'GET /api/dsh-bridge/health',
            'GET /api/dsh-bridge/models',
            'POST /api/dsh-bridge/chat',
            'POST /api/dsh-bridge/wait',
            'POST /api/dsh-bridge/send',
            'GET /api/dsh-bridge/state?sessionId=...',
            'POST /api/dsh-bridge/cancel',
          ],
        })
        return
      }
      if (method === 'GET' && suffix === '/models') {
        sendJson(res, 200, await models.catalog())
        return
      }
      if (method === 'POST' && suffix === '/chat') {
        await handleChat(req, res)
        return
      }
      if (method === 'POST' && suffix === '/wait') {
        await handleWait(req, res)
        return
      }
      if (method === 'POST' && suffix === '/send') {
        await handleSend(req, res)
        return
      }
      if (method === 'GET' && suffix === '/state') {
        const sessionId = url.searchParams.get('sessionId')
        if (!sessionId) {
          throw httpError(400, 'sessionId query parameter is required')
        }
        sendJson(res, 200, await sessions.state({ sessionId }, clientSignal(res)))
        return
      }
      if (method === 'POST' && suffix === '/cancel') {
        const body = await readJsonBody(req)
        const sessionId = requireSessionId(body)
        sendJson(res, 200, sessions.cancel({ sessionId }))
        return
      }
      sendJson(res, 404, { error: 'not found' })
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : remoteStatus(err)
      const payload = {
        error: typeof err?.message === 'string' && err.message ? err.message : 'internal error',
      }
      if (err?.code !== undefined && err?.code !== null) payload.code = err.code
      try {
        sendJson(res, status, payload)
      } catch {
        // Response already closed or socket gone; nothing left to do.
      }
    }
  }

  // Route registration (disposer returned by webServer.register).
  ctx.effect(() => {
    const dispose = webServer.register({
      kind: 'prefix',
      path: PREFIX,
      handler,
      auth: 'anonymous',
    })
    return () => dispose()
  })

  // Discovery file: ~/.dsh-agent-bridge/endpoint.json (never the token itself).
  ctx.effect(() => {
    const endpointPath = join(discoveryDir, 'endpoint.json')
    let cancelled = false
    mkdir(discoveryDir, { recursive: true })
      .then(() => {
        if (cancelled) return undefined
        const payload = {
          baseUrl,
          prefix: PREFIX,
          auth: authMode,
          updatedAt: new Date().toISOString(),
        }
        return writeFile(endpointPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
      })
      .catch((err) => {
        logWarn(`${NAME}: failed to write endpoint.json: ${err?.message ?? err}`)
      })
    return () => {
      cancelled = true
      // Best effort: only remove the file this plugin wrote; ignore failures.
      unlink(endpointPath).catch(() => {})
    }
  })

  // Skill: render the packaged SKILL.md template, write a rendered copy for
  // external agents, and register a runtime skill when the service exists.
  const skills = ctx.get('skills')
  const templateUrl = new URL('./skills/dsh-agent-bridge/SKILL.md', import.meta.url)
  ctx.effect(() => {
    const renderedPath = join(discoveryDir, 'SKILL.md')
    let cancelled = false
    let disposeSkill = null
    ;(async () => {
      let template
      try {
        template = await readFile(templateUrl, 'utf8')
      } catch (err) {
        // The template may not exist yet; HTTP endpoints are unaffected.
        logWarn(`${NAME}: skill template unavailable, skipping skill registration: ${err?.message ?? err}`)
        return
      }
      if (cancelled) return
      const authNote = cfg.token
        ? '本实例要求 Authorization: Bearer <token>，token 由 DSH 插件配置提供。'
        : '本实例未设置 token，直接调用即可。'
      const rendered = template
        .replaceAll('{{BASE_URL}}', baseUrl)
        .replaceAll('{{AUTH_NOTE}}', authNote)

      // Rendered copy (frontmatter kept) for external agents to pick up.
      try {
        await mkdir(discoveryDir, { recursive: true })
        if (!cancelled) await writeFile(renderedPath, rendered, 'utf8')
      } catch (err) {
        logWarn(`${NAME}: failed to write rendered SKILL.md: ${err?.message ?? err}`)
      }
      if (cancelled) return

      if (!skills) {
        logWarn(`${NAME}: skills service unavailable, runtime skill not registered`)
        return
      }
      const { meta, body } = splitFrontmatter(rendered)
      if (body.trim() === '') {
        logWarn(`${NAME}: skill template body is empty, skipping skill registration`)
        return
      }
      const skill = {
        name: NAME,
        description: meta.description || SKILL_DESCRIPTION_FALLBACK,
        content: body,
        source: 'runtime',
        provider: NAME,
        invocation: { modelInvocable: true, userInvocable: true },
      }
      if (meta.whenToUse) skill.whenToUse = meta.whenToUse
      try {
        disposeSkill = skills.register(skill)
      } catch (err) {
        logWarn(`${NAME}: skill registration failed: ${err?.message ?? err}`)
      }
    })().catch((err) => {
      logWarn(`${NAME}: skill setup failed: ${err?.message ?? err}`)
    })
    return () => {
      cancelled = true
      if (disposeSkill) {
        try {
          disposeSkill()
        } catch {
          // Disposer already ran or service gone; ignore.
        }
      }
      unlink(renderedPath).catch(() => {})
    }
  })
}
