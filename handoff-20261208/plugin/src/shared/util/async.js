/**
 * Timing helpers shared by the companion loops.
 *
 * Pure JS, no imports. The two timeout *contracts* below are separate exports on
 * purpose: they differ in what a timeout and a rejection mean, and a call site
 * must not be able to pick the wrong one by accident.
 */

/**
 * Race `promise` against `ms`.
 *
 * - the promise wins: its value, or its rejection (callers log the real reason
 *   instead of a generic "timeout");
 * - the timer wins: resolve with `timeoutValue` — browser-adapter and vision
 *   pass their own `TIMEOUT` sentinel and compare by identity;
 * - the losing promise is never left unhandled: the `settled` guard swallows a
 *   late settle, and a late rejection still goes through the handler below.
 */
export function raceTimeout(promise, ms, timeoutValue) {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(value)
    }
    const timer = setTimeout(() => finish(resolve, timeoutValue), Math.max(1, ms))
    Promise.resolve(promise).then(
      value => finish(resolve, value),
      error => finish(reject, error),
    )
  })
}

/**
 * Race `promise` against `ms`, resolving `null` when *either* the timer wins or
 * the promise rejects.
 *
 * `screen-loop.js` must keep polling after a failed capture/vision call, so for
 * it a timeout and an error are the same outcome: "nothing this round".
 */
export function raceTimeoutToNull(promise, ms) {
  return new Promise(resolve => {
    let settled = false
    const finish = value => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => finish(null), Math.max(1, ms))
    Promise.resolve(promise).then(finish, () => finish(null))
  })
}
