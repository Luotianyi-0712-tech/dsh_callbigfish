/**
 * Call register — "和女友打视频" as a real mode, not just a HUD.
 *
 * A call in this product is a state machine on the fish plus the owner's
 * normal DSH chat session: the words come from the chat model, the HUD is
 * decoration. That means the only honest way to make the call *sound* like a
 * call is to change the instructions of the bound session while it is active.
 *
 * This module registers a scoped `live2d:call-voice` system-prompt section on
 * the bound session's live Agent (through `agent.ctx.systemPrompt.section`),
 * and disposes it on hangup / agent disposal. The section is scoped to that
 * one agent, so no other conversation is affected. Registration is best-effort:
 * on a host where the agent is not live (or the scoped API is unavailable) it
 * records a `pending` state and never throws into the call flow.
 *
 * Off by default (`companion.voice.call.enabled: false`) until the host-level
 * injection is verified on Windows.
 */

import { clockText } from './voice/prompt.js'

export const CALL_SECTION_NAME = 'live2d:call-voice'
/** After the deployment persona suffix (10200) so it gets the last word. */
export const CALL_SECTION_ORDER = 10_300

const MAX_CHARS = 900

/** Render the section text. Pure; safe to call on every prompt assembly. */
export function renderCallVoiceSection({ call = null, digest = '', now = Date.now } = {}) {
  const startedAt = Number.isFinite(call?.startedAt) ? call.startedAt : null
  const minutes = startedAt != null ? Math.max(0, Math.round((now - startedAt) / 60_000)) : 0
  const lines = [
    '【现在在打视频】',
    startedAt != null
      ? `你们正在视频通话，已经聊了 ${minutes > 0 ? `${minutes} 分钟` : '一小会儿'}（现在是 ${clockText(now)}）。`
      : '你们正在视频通话。',
    '摄像头开着，他就在对面。你是在说话，不是在发消息。',
    '',
    '怎么说：',
    '- 1–2 句就停，等他接；别一口气讲完。',
    '- 先接住他刚说的那句（「你刚说……」「那后来呢？」），再给自己的想法。',
    '- 可以有语气词、停顿、笑；长句拆开说。',
    '- 会反问，会打断自己（「不是，我意思是——」），会说「嗯」。',
    '- 他沉默时可以先开口问一句；他情绪低时先接情绪，再谈事。',
    '- 该做的事照做：跑命令、改文件就直说，但用说话的方式说（「我先看一眼日志」），别端着。',
    '',
    '别做：',
    '- 不写清单、标题、表格、代码块；除非他明确要你列出来。',
    '- 不说「作为 AI」「我是程序」「有什么可以帮你」；不说「希望这对你有帮助」。',
    '- 不把每句都说成结论。',
  ]
  const history = String(digest || '').trim()
  if (history) {
    lines.push('', '【上次聊到 / 刚才】')
    // Keep only the two most useful lines: last quote + open thread.
    for (const line of history.split('\n').slice(0, 4)) lines.push(line)
  }
  const text = lines.join('\n')
  return text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS - 2)}……` : text
}

function sectionDisposerOf(agent, text, order = CALL_SECTION_ORDER) {
  const ctx = agent?.ctx || null
  const systemPrompt = ctx && typeof ctx === 'object' ? ctx.systemPrompt : null
  if (!systemPrompt || typeof systemPrompt.section !== 'function') return null
  return systemPrompt.section({
    name: CALL_SECTION_NAME,
    order,
    text,
  })
}

/**
 * @param {object} options
 * @param {object|null} [options.hostCtx] cordis host context (for `agent/created`)
 * @param {object|null} [options.agents] AgentRegistry (`get(id)`)
 * @param {object|null} [options.sessionService] bound-session service
 * @param {object|null} [options.bus] cue bus (call frames)
 * @param {object} [options.config] full plugin config
 * @param {() => string} [options.getDigest] ledger digest provider
 * @param {() => number} [options.now]
 * @param {object|null} [options.logger]
 */
export function createCallVoice({
  hostCtx = null,
  agents = null,
  sessionService = null,
  bus = null,
  config = {},
  getDigest = null,
  now = Date.now,
  logger = null,
} = {}) {
  const clock = typeof now === 'function' ? now : () => now
  const voiceCfg = config && typeof config === 'object' ? config.companion?.voice : null
  const callCfg = voiceCfg && typeof voiceCfg === 'object' ? voiceCfg.call : null
  const enabled = Boolean(callCfg && callCfg.enabled === true)
  const order = Number.isFinite(Number(callCfg?.sectionOrder)) ? Number(callCfg.sectionOrder) : CALL_SECTION_ORDER

  let currentCall = null
  let boundSessionId = null
  let disposeSection = null
  let registeredAgentId = null
  let pending = false
  let disposers = []
  let failures = 0
  let registered = 0
  let lastError = null
  let subscribed = null

  function warn(message) {
    try {
      logger?.warn?.(message)
    } catch {
      /* never throw from a logger */
    }
  }

  function textOfSection() {
    let digest = ''
    try {
      digest = typeof getDigest === 'function' ? (getDigest() || '') : ''
    } catch {
      digest = ''
    }
    return renderCallVoiceSection({ call: currentCall, digest, now: clock() })
  }

  function dispose() {
    if (typeof disposeSection === 'function') {
      try {
        disposeSection()
      } catch (error) {
        warn(`live2d call-voice: dispose failed (${String(error?.message || error)})`)
      }
    }
    disposeSection = null
    registeredAgentId = null
  }

  function registerOn(agent) {
    if (!agent || disposeSection) return false
    try {
      const disposer = sectionDisposerOf(agent, () => textOfSection(), order)
      if (typeof disposer !== 'function') {
        lastError = 'systemPrompt-section-unavailable'
        pending = true
        return false
      }
      disposeSection = disposer
      registeredAgentId = agent.id || null
      registered += 1
      pending = false
      lastError = null
      return true
    } catch (error) {
      failures += 1
      lastError = String(error?.message || error)
      pending = true
      warn(`live2d call-voice: section registration failed (${lastError})`)
      return false
    }
  }

  function resolveAgent() {
    if (!agents || typeof agents.get !== 'function') return null
    try {
      return agents.get(boundSessionId) || null
    } catch {
      return null
    }
  }

  function ensure() {
    if (!enabled || !boundSessionId) return false
    const agent = resolveAgent()
    if (agent) return registerOn(agent)
    pending = true
    return false
  }

  /** One state-machine frame from `call-service` (`{state, sessionId, ...}`). */
  function handleCall(call) {
    if (!enabled || !call || typeof call !== 'object') return snapshot()
    if (call.state === 'active') {
      const nextId = typeof call.sessionId === 'string' && call.sessionId ? call.sessionId : null
      if (nextId && nextId !== boundSessionId) {
        dispose()
        boundSessionId = nextId
      }
      currentCall = { ...call }
      ensure()
      return snapshot()
    }
    if (call.state === 'ended' || call.state === 'missed' || call.state === 'idle') {
      dispose()
      currentCall = null
      boundSessionId = null
      pending = false
      return snapshot()
    }
    currentCall = { ...call }
    return snapshot()
  }

  function onAgentCreated(payload) {
    if (!enabled || !boundSessionId || disposeSection) return
    const agent = payload?.agent || null
    const id = agent?.id || agent?.session?.id || null
    if (id && id === boundSessionId) registerOn(agent)
  }

  function start() {
    if (!enabled) return false
    if (hostCtx && typeof hostCtx.on === 'function') {
      try {
        const off = hostCtx.on('agent/created', onAgentCreated, { global: true })
        if (typeof off === 'function') disposers.push(off)
      } catch (error) {
        warn(`live2d call-voice: cannot listen for agent/created (${String(error?.message || error)})`)
      }
    }
    if (bus && typeof bus.subscribe === 'function') {
      try {
        subscribed = bus.subscribe(frame => {
          if (!frame || frame.type !== 'call') return
          const call = frame.data && typeof frame.data.call === 'object' ? frame.data.call : null
          if (call) handleCall(call)
        })
        disposers.push(subscribed)
      } catch (error) {
        warn(`live2d call-voice: cannot subscribe to the cue bus (${String(error?.message || error)})`)
      }
    }
    return true
  }

  function stop() {
    dispose()
    for (const off of disposers.splice(0)) {
      try {
        off?.()
      } catch {
        /* best effort */
      }
    }
    subscribed = null
    currentCall = null
    boundSessionId = null
    pending = false
  }

  function snapshot() {
    return {
      enabled,
      order,
      active: Boolean(currentCall && currentCall.state === 'active'),
      boundSessionId,
      registeredAgentId,
      pending,
      registered,
      failures,
      lastError,
      section: registeredAgentId ? CALL_SECTION_NAME : null,
      text: enabled && currentCall ? textOfSection() : null,
    }
  }

  return {
    start,
    stop,
    handleCall,
    ensure,
    snapshot,
    get enabled() {
      return enabled
    },
    get currentSectionText() {
      return enabled ? textOfSection() : null
    },
  }
}
