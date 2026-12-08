/**
 * Barrel for the v3 performance layer — the only motion layer since S7.
 *
 * The v2 procedural motion tree and the unused experiment modules were
 * deleted; the client imports from here (or from the individual v3 modules)
 * directly.
 *
 * Everything here is pure JS: no DOM, no fs, no network.
 */
export { createEngine } from './engine.js'
export { createExpressionStore } from './expression-store.js'
export { GESTURES } from './hand-controller.js'
export { EXPRESSIONS } from './expression-layer.js'

// Runtime layers the page composes (S4/S5/S6). Exported so an external harness
// can build the same stack without importing each module by path.
export { createBody, OVERLAY_KEYS } from './body-dsl.js'
export { createLine, ACTION_CPS, DISPLAY_CPS } from './line.js'
export { createView } from './view.js'
export { createBehavior } from './behavior.js'
export { createContent } from './content.js'
export { createInteraction } from './interaction.js'
export { createEventBridge } from './events.js'
export { createSpeakingDirector } from './speaking-director.js'
