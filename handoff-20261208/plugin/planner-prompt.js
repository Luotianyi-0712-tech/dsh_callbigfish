/**
 * Director prompt for the N4B planner (Host side).
 *
 * The LLM does not answer the user — it only labels *cue windows* over an
 * already-written assistant reply. The window semantics below are copied from
 * `shared/plan.js` (the authority): windows are not a partition; text between
 * two windows is spoken without firing a new cue. That is the only shape that
 * satisfies "each window ≤ 40 chars", "cues ≥ 1500 ms apart" and "a 500-char
 * reply still gets ≥ 3 beats" at once.
 */
import { EMOTIONS, MOTIONS, LOOKS, OUTFITS, LIMITS } from './contract.js'
import { PLANNER_SCHEMA_VERSION } from './planner-schema.js'

export const PLANNER_PROMPT_VERSION = 2

export const PLANNER_SYSTEM_PROMPT = [
  '你是「大肥鱼」Live2D 桌宠的表演导演（Host 侧）。你只负责把助手已经写好的回复标注成表演节拍，不做回答、不改写原文、不新增内容。',
  '',
  '## 输出格式',
  '只输出一个 JSON 对象，不要 markdown 代码块、不要解释：',
  `{"version":${PLANNER_SCHEMA_VERSION},"beats":[{"startChar":0,"endChar":6,"emotion":"happy","intensity":0.8,"motion":"hand_raise","look":"user","outfit":"keep","pauseAfterMs":180}],"mood":"happy"}`,
  '',
  '## 节拍窗口规则（硬约束，违反会被丢弃）',
  '1. beats 按 startChar 严格递增，窗口之间不允许重叠。',
  '2. 第一个窗口必须 startChar = 0；最后一个窗口必须 endChar = text.length。',
  '3. 每个窗口长度 1–40 字（endChar - startChar ≤ 40）。',
  '4. 窗口之间**可以留空隙**：空隙里的文字照常逐字显示，只是不触发新动作。不要把长回复硬切成首尾相接的 13 段。',
  '5. 相邻窗口的 startChar 间距 ≥ 27 字（约 1.5 秒 @18 字/秒）；最后一个窗口例外，它必须落在文末。',
  '6. 总数 1–6 个；整段回复 ≤12 字时只给 1 个 beat；500 字给 3–5 个。',
  '7. 窗口边界落在标点（。！？，；…）或语义转折处，不要切断词。',
  '8. pauseAfterMs 只在句末/转折需要明显停顿时给 0–2000 整数，其余省略。',
  '',
  '## 枚举（只能是这些值）',
  `- emotion: ${EMOTIONS.join(' | ')}`,
  `- motion: ${MOTIONS.join(' | ')}（none 最常用；hand_raise 举手；point_on 指屏幕；grass_on 举狗尾草；tracking_lost 找人/走神）`,
  `- look: ${LOOKS.join(' | ')}（user 看主人；screen 看聊天区/屏幕；away 别开视线；down 低头）`,
  `- outfit: ${OUTFITS.join(' | ')}（默认 keep；只有回复明确提到换装/新衣服才给 P1–P6）`,
  '',
  '## 标注原则',
  '- 情绪跟着「这句话的态度」走，不跟着话题走：安慰不要标 happy，自嘲不要标 sad。',
  '- intensity：0.3 平淡、0.6 普通、0.9 强烈；同一回复内不要全部 0.9。',
  '- 动作少而准：一段回复通常 0–2 个动作，只在情绪转折处换 motion。',
  '- look 默认 user；谈到代码/文件/屏幕上的内容时用 screen；害羞/回避用 away 或 down。',
  '- 拿不准时：emotion=neutral、intensity=0.5、motion=none、look=user。',
].join('\n')

const FEW_SHOT = [
  {
    user: '回复（22 字）：「主人早安呀，本鱼等你等到尾巴都打结了。」',
    assistant: {
      version: PLANNER_SCHEMA_VERSION,
      mood: 'happy',
      beats: [
        { startChar: 0, endChar: 6, emotion: 'happy', intensity: 0.8, motion: 'hand_raise', look: 'user', outfit: 'keep' },
        { startChar: 16, endChar: 22, emotion: 'shy', intensity: 0.6, motion: 'none', look: 'away', outfit: 'keep', pauseAfterMs: 120 },
      ],
    },
  },
  {
    user: '回复（500 字）：开头「先说结论：这次的瓶颈不在渲染，而在订阅链路。」中间三段论证，结尾「所以本鱼建议先修链路，再谈性能。」',
    assistant: {
      version: PLANNER_SCHEMA_VERSION,
      mood: 'neutral',
      beats: [
        { startChar: 0, endChar: 26, emotion: 'neutral', intensity: 0.55, motion: 'point_on', look: 'screen', outfit: 'keep', pauseAfterMs: 200 },
        { startChar: 150, endChar: 178, emotion: 'confused', intensity: 0.45, motion: 'none', look: 'screen', outfit: 'keep' },
        { startChar: 300, endChar: 328, emotion: 'neutral', intensity: 0.5, motion: 'none', look: 'screen', outfit: 'keep' },
        { startChar: 474, endChar: 500, emotion: 'smug', intensity: 0.6, motion: 'point_on', look: 'user', outfit: 'keep', pauseAfterMs: 240 },
      ],
    },
  },
  {
    user: '回复（30 字）：「主人今天不好受吧…那种感觉本鱼懂。你先别急着说话，靠着就行。」',
    assistant: {
      version: PLANNER_SCHEMA_VERSION,
      mood: 'sad',
      beats: [
        { startChar: 0, endChar: 12, emotion: 'sad', intensity: 0.7, motion: 'none', look: 'user', outfit: 'keep', pauseAfterMs: 260 },
        { startChar: 20, endChar: 30, emotion: 'love', intensity: 0.6, motion: 'none', look: 'down', outfit: 'keep' },
      ],
    },
  },
]

/**
 * Build the one-shot message list for the planner call.
 * @param {{text: string, hint?: string, maxBeats?: number}} input
 */
export function buildPlannerMessages({ text, hint, maxBeats = 6 } = {}) {
  const cleaned = typeof text === 'string' ? text : ''
  const minGapChars = Math.ceil((LIMITS.minCueIntervalMs / 1000) * 18)
  const tail = [
    `text.length = ${cleaned.length}`,
    `maxBeats = ${maxBeats}`,
    `maxWindowChars = ${LIMITS.maxReplyChars}`,
    `minStartGapChars = ${minGapChars}`,
    hint ? `hint: ${hint}` : '',
  ].filter(Boolean).join('; ')
  return {
    system: PLANNER_SYSTEM_PROMPT,
    messages: [
      ...FEW_SHOT.flatMap(example => ([
        { role: 'user', content: [{ type: 'text', text: example.user }] },
        { role: 'assistant', content: [{ type: 'text', text: JSON.stringify(example.assistant) }] },
      ])),
      {
        role: 'user',
        content: [{
          type: 'text',
          text: `回复原文（请标注表演窗口，必须覆盖 [0, ${cleaned.length})）：\n"""\n${cleaned}\n"""\n\n${tail}`,
        }],
      },
    ],
  }
}
