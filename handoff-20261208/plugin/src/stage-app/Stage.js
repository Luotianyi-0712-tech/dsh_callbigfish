/**
 * Stage · orchestration + JSX (W7 split of src/client.js).
 *
 * The old 1,346-line single-closure Stage is now four hook modules plus this
 * file. Nothing here is new behaviour: the hook calls below are the original
 * segments in their original order, so React sees the same hook sequence and
 * the same effect dependency arrays as before.
 *
 * Web (DSH overlay) uses every default; the desktop page passes
 * fill / desktop / fpsCap / onWindowDrag / maxRenderDpr.
 */
const REACT_STUB = { createElement: () => null, Component: class Component {}, Fragment: 'Fragment' }
const React = (typeof require === 'function' ? require('react') : null) || REACT_STUB

import { MemoryPanel, CompanionPanel } from '../panels.js'
import { VoicePanel } from '../voice-panel.js'
import { SpeechBubble } from '../bubble.js'
import { writeVoiceMode } from '../voice-mode.js'
import { useStageLive, useStageCompanion, useStageSpeech } from './use-stage-live.js'
import { useStageCue, useStageDirect } from './use-stage-cue.js'
import { useStageVoiceDemo, useStageGestures, useStageBridge } from './use-stage-bridge.js'
import { useStageRhythm, useStageRender } from './use-stage-loop.js'

function Toolbar({ stage, hidden, setHidden, controls, panel, setPanel, idleEnabled, onToggleIdle, onVoiceDemo, onEnter, onLeave }) {
  const button = (label, title, onClick) => React.createElement('button', {
    key: label,
    type: 'button',
    title,
    'aria-label': title,
    onClick,
    style: {
      width: 28, height: 28, borderRadius: 9, border: '1px solid #ffffff33',
      background: '#101a2bcc', color: '#dcecff', cursor: 'pointer', fontSize: 14,
      lineHeight: '26px', padding: 0,
    },
  }, label)

  if (hidden) {
    return React.createElement('button', {
      type: 'button',
      'data-testid': 'live2d-restore',
      title: '显示大肥鱼',
      onClick: () => setHidden(false),
      style: {
        position: 'fixed', right: 16, bottom: 16, zIndex: 3, width: 40, height: 40,
        borderRadius: 99, border: '1px solid #ffffff33', background: '#101a2bcc',
        color: '#dcecff', cursor: 'pointer', fontSize: 20, pointerEvents: 'auto',
      },
    }, '🐋')
  }

  return React.createElement('div', {
    'data-testid': 'live2d-toolbar',
    onPointerEnter: onEnter,
    onPointerLeave: onLeave,
    style: {
      position: 'fixed', right: 18, bottom: 84, zIndex: 3, display: 'flex',
      flexDirection: 'column', gap: 5, padding: 5, borderRadius: 12,
      background: '#0b1626b8', border: '1px solid #ffffff22', opacity: controls ? 1 : 0,
      pointerEvents: controls ? 'auto' : 'none', transition: 'opacity 140ms ease',
      backdropFilter: 'blur(6px)',
    },
  },
    button('＋', '放大', stage.zoomIn),
    button('－', '缩小', stage.zoomOut),
    button('⟲', '复位', stage.reset),
    button('调', '调整模式', () => stage.setAdjusting(!stage.adjusting)),
    button('🧠', '记忆与心情', () => setPanel(panel === 'memory' ? null : 'memory')),
    button('🎬', '陪伴面板', () => setPanel(panel === 'companion' ? null : 'companion')),
    button('🔊', '声音设置', () => setPanel(panel === 'voice' ? null : 'voice')),
    button('🎧', '真实语音口型演示（音频时钟 + RMS）', onVoiceDemo),
    button(idleEnabled ? '💤' : '🔇', idleEnabled ? '关闭主动冒话' : '开启主动冒话', onToggleIdle),
    button('隐', '隐藏', () => setHidden(true)),
  )
}

/**
 * The stage. Web (DSH overlay) uses every default; the desktop page (B2) passes
 * `fill desktop fpsCap={n} onWindowDrag`.
 *
 *   fill          host becomes `position:fixed; inset:0; 100%x100%` (window = canvas)
 *   desktop       no toolbar/panels/grip, no internal pan/zoom/persistence; the
 *                 shell moves the window and the desktop page owns `fit_window`
 *   fpsCap        >0 caps the renderer half of the rAF loop (speech clock stays)
 *   onWindowDrag  left-button drag from the character -> OS window drag
 */
export function Stage({
  useSessions,
  source = null,
  fill = false,
  desktop = false,
  fpsCap = 0,
  onWindowDrag = null,
  panelOpen = false,
  onPanelClose = null,
  // R10 M6: the offline stage passes bundled asset URLs (else the host routes).
  modelUrl = null,
  coreUrl = null,
  offline = false,
  // H6: canvas DPR cap (host `stage.maxRenderDpr`; renderer default is the
  // shared contract's 2).
  maxRenderDpr = 0,
}) {
  // W7: orchestration only. Each call is a verbatim segment of the old single
  // closure; the order and the effect dependency arrays are unchanged.
  const stageLive = useStageLive({ useSessions, source })
  const stageCue = useStageCue(stageLive, { fill, desktop })
  useStageCompanion(stageLive)
  const stageVoice = useStageVoiceDemo(stageLive, stageCue)
  const stageGesture = useStageGestures(stageLive, stageCue, stageVoice, { desktop, onWindowDrag })
  useStageRhythm(stageLive, stageCue)
  useStageRender(stageLive, stageCue, { modelUrl, coreUrl, maxRenderDpr, fpsCap })
  useStageSpeech(stageLive, stageCue)
  useStageBridge(stageLive, stageCue)
  const stageDirect = useStageDirect(stageLive, stageCue)

  const {
    status, sessionId, live, speech, hidden, setHidden, controls, setControls, error,
    manualCue, autoCue, autoCueCount, neutralCount, neutralDelay, planSource, projection,
    companionLive, companionState, bubbleVisible, playerRef, setSpeech, hostRef,
  } = stageLive
  const {
    panel, setPanel, notice, setNotice, tapCount, lastTapRegion, idleCount, idleEnabled,
    setIdleEnabled, debugHud, layout, voiceMode, setVoiceMode, voiceDemo, controlsTimerRef,
    emojiBubble, stageElRef, hudRef,
  } = stageCue
  const { stage, anchor } = stageGesture
  const { playVoiceDemo } = stageVoice
  const { acceptedCueKey } = stageDirect

  const onEnterControls = () => {
    window.clearTimeout(controlsTimerRef.current)
    setControls(true)
  }
  const onLeaveControls = () => {
    window.clearTimeout(controlsTimerRef.current)
    controlsTimerRef.current = window.setTimeout(() => setControls(false), 900)
  }

  const bubble = speech && bubbleVisible
    ? React.createElement(SpeechBubble, {
      text: speech.visibleText,
      visible: speech.visibleText,
      anchor,
      done: speech.done,
      theme: 'auto',
      onSkip: () => {
        playerRef.current?.skip()
        setSpeech(playerRef.current?.snapshot || speech)
      },
    })
    : notice
      ? React.createElement(SpeechBubble, {
        text: notice.text,
        visible: notice.text,
        anchor,
        done: true,
        theme: 'auto',
        onSkip: () => setNotice(null),
      })
      : null

  return React.createElement(
    React.Fragment,
    null,
    React.createElement('div', {
      id: 'live2d-fatfish-stage',
      ref: stageElRef,
      'data-testid': 'live2d-fatfish-stage',
      'data-status': status,
      'data-session': sessionId || '',
      'data-scale': String(stage.scale),
      'data-x': String(stage.x),
      'data-y': String(stage.y),
      'data-visible-chars': String(speech?.charIndex || 0),
      'data-speech-done': String(!!speech?.done),
      'data-cue': manualCue ? JSON.stringify(manualCue) : '',
      'data-auto-cue': autoCue ? JSON.stringify(autoCue) : '',
      'data-auto-cue-count': String(autoCueCount),
      'data-neutral-count': String(neutralCount),
      'data-neutral-delay': String(neutralDelay),
      'data-plan-source': planSource,
      'data-cue-count': String(projection?.cueCount || 0),
      'data-projection': projection ? JSON.stringify(projection) : '',
      'data-accepted-cue-key': acceptedCueKey,
      'data-live-supported': String(live.supported !== false),
      'data-panel': panel || '',
      'data-notice': notice ? notice.source : '',
      'data-tap-count': String(tapCount),
      'data-last-tap-region': lastTapRegion,
      'data-idle-count': String(idleCount),
      'data-idle-enabled': String(idleEnabled),
      'data-companion': companionLive ? 'speech' : (companionState.status || 'idle'),
      'data-voice-mode': voiceMode,
      'data-voice-demo': voiceDemo,
      'data-motion-v3': 'true',
      'data-fill': String(fill),
      'data-desktop': String(desktop),
      'data-fps-cap': String(fpsCap),
      style: {
        ...stage.style,
        zIndex: 1,
        opacity: hidden ? 0 : 1,
        transition: 'opacity 180ms ease',
      },
    },
      React.createElement('div', {
        ref: hostRef,
        'aria-label': '大肥鱼 Live2D 舞台',
        role: 'img',
        style: {
          ...layout.hostStyle,
          ...stage.innerStyle,
          outline: stage.adjusting ? '1px dashed #7fb6ff88' : 'none',
          outlineOffset: 6,
        },
      }),
      // B1: desktop hides the adjust grip; the shell moves the window and the
      // desktop page owns the zoom, so there is nothing to nudge by hand.
      layout.showGrip ? React.createElement('button', {
        type: 'button',
        'data-testid': 'live2d-grip',
        'aria-label': '拖动大肥鱼',
        title: '拖动大肥鱼',
        onPointerEnter: onEnterControls,
        onPointerLeave: onLeaveControls,
        onClick: () => setControls(value => !value),
        style: {
          position: 'absolute', right: 28, bottom: 28, width: 22, height: 22,
          borderRadius: 99, border: '1px solid #ffffff33', background: '#101a2b88',
          color: '#dcecff', cursor: 'grab', pointerEvents: 'auto', zIndex: 2,
          opacity: 0.45,
        },
      }, '⋮') : null,
    ),
    bubble,
    emojiBubble && anchor
      ? React.createElement('div', {
          'data-testid': 'live2d-emoji-bubble',
          'aria-hidden': 'true',
          style: {
            position: 'fixed',
            left: anchor.x,
            top: anchor.y,
            transform: 'translate(-50%, -110%)',
            padding: '4px 10px',
            borderRadius: 999,
            background: 'rgba(16, 26, 43, 0.82)',
            border: '1px solid rgba(180, 215, 255, 0.35)',
            color: '#eaf4ff',
            fontSize: 26,
            lineHeight: 1.2,
            fontWeight: 600,
            pointerEvents: 'none',
            zIndex: 4,
            textShadow: '0 1px 6px rgba(0,0,0,0.5)',
          },
        }, emojiBubble.symbol)
      : null,
    // B1 desktop: no toolbar / memory / screen / voice entries. The desktop
    // shell's tray owns those; keeping them would add dead UI to the bbox window.
    layout.showToolbar ? React.createElement(Toolbar, {
      stage, hidden, setHidden, controls, panel, setPanel,
      idleEnabled,
      onToggleIdle: () => setIdleEnabled(value => !value),
      onVoiceDemo: () => { setPanel(null); playVoiceDemo() },
      onEnter: onEnterControls, onLeave: onLeaveControls,
    }) : null,
    layout.showPanels ? React.createElement(MemoryPanel, {
      open: panel === 'memory',
      onClose: () => setPanel(null),
    }) : null,
    layout.showPanels ? React.createElement(CompanionPanel, {
      open: panel === 'companion',
      onClose: () => setPanel(null),
    }) : null,
    layout.showPanels && panel === 'voice' ? React.createElement('div', {
      'data-testid': 'live2d-voice-host',
      style: { position: 'fixed', right: 408, top: 18, width: 352, zIndex: 4, pointerEvents: 'auto' },
    },
      React.createElement('button', {
        type: 'button', 'aria-label': '关闭声音面板', onClick: () => setPanel(null),
        style: { position: 'absolute', right: 8, top: 6, zIndex: 2, padding: '1px 7px', borderRadius: 8, border: '1px solid #ffffff2e', background: '#15243a', color: '#dcecff', cursor: 'pointer' },
      }, '×'),
      React.createElement(VoicePanel, {
        endpoint: '/api/live2d-fatfish',
        mode: voiceMode,
        onModeChange: mode => {
          setVoiceMode(mode)
          try { writeVoiceMode(window.localStorage, mode) } catch {}
        },
      })) : null,
    // 通话 / 设置只在 DSH 的「陪伴通话」「陪伴设置」对话框里；桌面鱼窗口不再挂
    // 悬浮面板（`panelOpen` / `onPanelClose` 仅保留给壳的状态同步）。

    debugHud ? React.createElement('pre', {
      ref: hudRef,
      'data-testid': 'live2d-debug-hud',
      style: {
        position: 'fixed', left: 12, bottom: 12, zIndex: 6, margin: 0, padding: '8px 10px',
        borderRadius: 10, background: '#06101ce6', border: '1px solid #ffffff22',
        color: '#9fe7ff', font: '11px/1.5 ui-monospace, SFMono-Regular, monospace',
        pointerEvents: 'none', whiteSpace: 'pre-wrap', maxWidth: 600,
      },
    }, 'debug hud loading…') : null,
    error ? React.createElement('div', {
      role: 'alert',
      style: {
        position: 'fixed', right: 18, bottom: 18, zIndex: 4,
        color: '#ffb4ad', background: '#2a0f12dd', border: '1px solid #ff8a8044',
        borderRadius: 10, padding: '7px 10px', font: '12px/1.4 monospace',
      },
    }, error) : null,
  )
}
