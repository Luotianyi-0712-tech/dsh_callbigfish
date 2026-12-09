/**
 * W6 · boot subsystem: diagnostics / error layer.
 *
 * Moved verbatim out of `desktop-stage.js:1134-1196` (W6 Step 5). The three
 * functions are the only way the other subsystems report failures; the retry
 * button re-runs whichever `soft` handler the current error installed.
 */
export function createStatus(ctx) {
  const { win, doc, now, handle, errorEls, statusEl, timers, state } = ctx

  /* ---------------- diagnostics / error layer ---------------- */

  state.retryAction = () => {
    try { win.location.reload() } catch {}
  }

  function setStatus(text, tone = 'info', ms = 0) {
    if (!statusEl) return
    win.clearTimeout(timers.statusTimer)
    if (!text) {
      statusEl.textContent = ''
      statusEl.dataset.visible = 'false'
      return
    }
    statusEl.textContent = text
    statusEl.dataset.tone = tone
    statusEl.dataset.visible = 'true'
    if (ms > 0) {
      timers.statusTimer = win.setTimeout(() => setStatus(''), ms)
    }
  }

  function showError({ title, message, hint = '', key = null, retry = true, soft = null }) {
    const entry = { key, title, message, hint, at: now() }
    handle.errors.push(entry)
    if (handle.errors.length > 20) handle.errors.splice(0, handle.errors.length - 20)
    handle.lastError = entry
    doc.documentElement.dataset.fatfishError = key || 'error'
    if (!errorEls.root) return
    if (errorEls.title) errorEls.title.textContent = title
    if (errorEls.message) errorEls.message.textContent = message
    if (errorEls.hint) {
      errorEls.hint.textContent = hint
      errorEls.hint.hidden = !hint
    }
    if (errorEls.retry) errorEls.retry.hidden = !retry
    errorEls.root.dataset.visible = 'true'
    errorEls.root.dataset.key = key || 'error'
    state.retryAction = typeof soft === 'function' ? soft : () => { try { win.location.reload() } catch {} }
    win.console?.error?.(`[fatfish-desktop] ${title}: ${message}`)
  }

  function clearError(key = null) {
    if (key && handle.lastError && handle.lastError.key !== key) return
    handle.lastError = null
    delete doc.documentElement.dataset.fatfishError
    if (errorEls.root) {
      errorEls.root.dataset.visible = 'false'
      delete errorEls.root.dataset.key
    }
  }

  if (errorEls.retry) {
    errorEls.retry.addEventListener('click', () => {
      const action = state.retryAction
      clearError()
      try { action() } catch (error) { win.console?.warn?.(`[fatfish-desktop] retry failed: ${String(error?.message || error)}`) }
    })
  }

  return { setStatus, showError, clearError }
}
