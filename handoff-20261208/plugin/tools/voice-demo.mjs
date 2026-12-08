#!/usr/bin/env node
/**
 * Offline demo for the human voice path (no network, no credentials).
 *
 * Replays a six-step co-watching scene with a canned model, so the ledger →
 * prompt → beats → cue loop can be inspected without a host. Useful as L1
 * evidence for the "会说话 2.1" task and as a debugging aid when the real
 * model misbehaves.
 *
 *   node tools/voice-demo.mjs            # human-readable transcript
 *   node tools/voice-demo.mjs --json     # machine-readable steps
 */
import { createVoiceEngine } from '../src/companion/voice/index.js'
import { createDialogueLedger } from '../src/companion/voice/ledger.js'
import { moodFor } from '../src/companion/voice/emotion.js'
import { registerViolations, spokenStats } from '../src/companion/voice/humanize.js'

const NOW = Date.UTC(2026, 11, 6, 11, 40, 0) // 19:40 local (UTC+8)
const MINUTE = 60_000

const SCENE = [
  {
    at: NOW,
    observation: {
      source: 'screen', scene: 'comedy', sceneConfidence: 0.82, intensity: 6,
      gist: '总裁被泼咖啡', comment: '总裁被泼了一身咖啡，僵在原地，秘书在旁边憋笑。', hash: 'o1',
    },
    act: 'react',
    reply: '{"beats":["噗。","西装比人先反应过来。"],"emotion":"happy","intensity":0.65,"thread":{"action":"open","topic":"西装牛奶"}}',
  },
  {
    at: NOW + 45_000,
    owner: '这男主也太木了',
    observation: {
      source: 'screen', scene: 'comedy', sceneConfidence: 0.80, intensity: 7,
      gist: '男主面瘫念台词', comment: '男主面无表情一字一顿地说「女人，你成功引起了我的注意」。', hash: 'o2',
    },
    reply: '{"beats":["木？","这不叫木，是没救了。"],"emotion":"smug","intensity":0.7,"thread":{"action":"continue","topic":"男主木头"}}',
  },
  {
    at: NOW + 2 * MINUTE,
    observation: {
      source: 'screen', scene: 'comedy', sceneConfidence: 0.78, intensity: 6,
      gist: '男主接住女主', comment: '女主在楼梯上踩空，男主伸手把她接住，两个人贴得很近。', hash: 'o3',
    },
    act: 'react',
    reply: '{"beats":["嗯，这接法一看就练过。"],"emotion":"happy","intensity":0.55,"thread":{"action":"continue","topic":"男主木头"}}',
  },
  {
    at: NOW + 10 * MINUTE,
    observation: {
      source: 'screen', scene: 'sad', sceneConfidence: 0.85, intensity: 7,
      gist: '雨夜送伞', comment: '雨夜，老父亲把唯一的伞塞给女儿，自己转身走进雨里。', hash: 'o4',
    },
    act: 'react',
    reply: '{"beats":["不是，就一把伞啊。","……我鼻子有点堵。"],"emotion":"sad","intensity":0.6,"thread":{"action":"open","topic":"雨夜送伞"}}',
  },
  {
    at: NOW + 11 * MINUTE + 20_000,
    owner: '我爸也这样',
    observation: {
      source: 'screen', scene: 'sad', sceneConfidence: 0.86, intensity: 8,
      gist: '女儿回头父亲还在', comment: '女儿回头，发现父亲还站在雨里看着她，没走。', hash: 'o5',
    },
    reply: '{"beats":["……嗯。","你爸那样的人，是不是从来不说这些。"],"emotion":"sad","intensity":0.65,"thread":{"action":"continue","topic":"爸爸"}}',
  },
  {
    at: NOW + 15 * MINUTE,
    observation: {
      source: 'screen', scene: 'music', sceneConfidence: 0.70, intensity: 3,
      gist: '片尾字幕', comment: '片尾字幕滚动，片尾曲响起。', hash: 'o6',
    },
    act: 'open',
    reply: '{"beats":["这歌还可以。","你要不要靠过来一点。"],"emotion":"love","intensity":0.55}',
  },
]

function mockLlm(replies) {
  let index = 0
  return {
    stream(options) {
      const raw = replies[Math.min(index, replies.length - 1)]
      index += 1
      return (async function* generate() {
        yield { type: 'text-delta', text: raw }
      })()
    },
    get calls() {
      return index
    },
    options: [],
  }
}

function sceneLabel(id) {
  return { comedy: '喜剧', sad: '悲伤电影', music: '音乐', unknown: '未知' }[id] || id
}

async function main() {
  const json = process.argv.includes('--json')
  const now = () => NOW
  const ledger = createDialogueLedger({ now })
  const llm = mockLlm(SCENE.map(step => step.reply))
  const engine = createVoiceEngine({
    llm,
    config: { companion: { session: { provider: 'demo', model: 'demo' }, voice: { mode: 'human' } } },
    ledger,
    now,
  })

  const steps = []
  for (let i = 0; i < SCENE.length; i += 1) {
    const step = SCENE[i]
    if (step.owner) engine.noteUser({ text: step.owner, at: step.at, sessionId: 'demo' })
    const digest = ledger.digest({ at: step.at })
    const result = await engine.speak({
      observation: step.observation,
      mode: 'watch',
      act: step.act || null,
      at: step.at,
    })
    const mood = result.ok && !result.silent ? moodFor(result.text) : null
    steps.push({
      n: i + 1,
      clock: `${new Date(step.at).toISOString().slice(11, 19)}Z`,
      scene: sceneLabel(step.observation.scene),
      owner: step.owner || null,
      digest,
      ok: result.ok,
      silent: result.silent === true,
      act: result.act,
      beats: result.beats || [],
      text: result.text || '',
      emotion: result.emotion || null,
      intensity: result.intensity ?? null,
      cue: mood ? { emotion: result.emotion || mood.emotion, intensity: result.intensity ?? mood.intensity } : null,
      violations: result.ok && result.text ? registerViolations(result.text) : [],
      stats: result.ok && result.text ? spokenStats(result.text) : null,
    })
  }

  if (json) {
    process.stdout.write(JSON.stringify({ steps }, null, 2))
    return
  }

  const lines = ['# 会说话 2.1 · 离线演示（canned model）', '']
  for (const step of steps) {
    lines.push(`## ${step.n}. ${step.scene} · ${step.clock}`)
    if (step.owner) lines.push(`主人：${step.owner}`)
    const her = step.silent ? '（选择不说，只做表情）' : step.beats.map(beat => `「${beat}」`).join(' ')
    lines.push(`她（${step.act}）：${her}`)
    if (step.cue) lines.push(`cue：${step.cue.emotion} · ${step.cue.intensity}`)
    if (step.violations && step.violations.length > 0) lines.push(`⚠ 书面腔：${step.violations.join(',')}`)
    if (step.stats) lines.push(`字数：${step.stats.chars} · 拍数：${step.stats.beats} · 变异系数：${step.stats.coefficient.toFixed(2)}`)
    lines.push('')
  }
  lines.push('---')
  lines.push('台账（最终）：')
  lines.push(ledger.digest({ at: NOW + 15 * MINUTE }))
  process.stdout.write(`${lines.join('\n')}\n`)
}

main().catch(error => {
  console.error(error)
  process.exit(1)
})
