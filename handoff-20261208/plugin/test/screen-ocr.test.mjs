/**
 * N5 · Host-side OCR tests — the only surviving screen module.
 *
 * `screen/ocr.js` is live: `index.js` creates it, `routes.js` serves
 * `op=screen-ocr`. The browser capture / pipeline / SRT / spoiler chain was
 * retired together with `src/screen-runtime.js` (2026-12-09 dead-code
 * cleanup), so this file keeps only the OCR degradation contract and the Host
 * request shape.
 *
 * Run: node test/screen-ocr.test.mjs
 */
import assert from 'node:assert/strict'

import {
  DEFAULT_LANG,
  decodeImagePayload,
  createScreenOcr,
  handleScreenOcrRequest,
  loadTesseract,
  sniffImage,
} from '../screen/ocr.js'

let checks = 0
const ok = () => { checks += 1 }

/* ---------------------------------------------------------------- */
/* 1. OCR degradation: bad images never reach tesseract, a missing   */
/*    engine degrades instead of throwing                           */
/* ---------------------------------------------------------------- */

{
  const missing = createScreenOcr()
  const bad = await missing.recognize(Buffer.from('not-an-image'))
  assert.equal(bad.ok, false)
  assert.equal(bad.reason, 'bad-image', 'garbage never reaches tesseract')
  assert.equal(missing.snapshot().failures, 1)
  const tiny = await missing.recognize(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  assert.equal(tiny.ok, false)
  assert.equal(tiny.reason, 'bad-image')
  // A real 1x1 PNG passes image sniffing, then fails on the missing engine
  // (not on the image path), which is the intended graceful degradation.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nGQAAAAASUVORK5CYII=', 'base64')
  assert.equal(sniffImage(png), 'image/png')
  const noEngine = await missing.recognize(png)
  assert.equal(noEngine.ok, false)
  assert.match(noEngine.reason, /ocr-unavailable/, 'valid image reaches engine resolution')
  assert.match(noEngine.reason, /optional dependency tesseract\.js is not installed/, 'the message says what to install')
  // H15: the engine is only looked up as a normal package. No CWD guess, no
  // author-machine path, no "tried <list of roots>" wall of text.
  assert.doesNotMatch(noEngine.reason, /lab[/\\]node_modules|N5_TESSERACT_ROOTS|home[/\\]luo/)

  const loadError = await loadTesseract().then(() => null, (error) => error)
  assert.ok(loadError, 'loadTesseract rejects when the optional dependency is missing')
  assert.equal(loadError.code, 'ocr-unavailable')
  assert.match(loadError.message, /npm i tesseract\.js/, 'the fix is spelled out')
}
ok()

/* ---------------------------------------------------------------- */
/* 1b. companion language decides the language packs (H29)          */
/* ---------------------------------------------------------------- */

{
  assert.equal(DEFAULT_LANG, 'chi_sim+eng', 'the documented fallback is Chinese + English')
  assert.equal(createScreenOcr({ language: 'zh' }).lang, 'chi_sim+eng')
  assert.equal(createScreenOcr({ language: 'en' }).lang, 'eng', 'an English host does not need chi_sim')
  assert.equal(createScreenOcr({ language: 'en', lang: 'chi_sim' }).lang, 'chi_sim', 'an explicit lang always wins')
  assert.equal(createScreenOcr({ lang: ['chi_sim', 'eng'] }).lang.join('+'), 'chi_sim+eng')
}
ok()

/* ---------------------------------------------------------------- */
/* 2. Payload decoding guard rails                                  */
/* ---------------------------------------------------------------- */

{
  const decoded = decodeImagePayload('data:image/jpeg;base64,AAAA')
  assert.equal(decoded.ok, false, '3-byte fake JPEG is rejected before tesseract')
  assert.equal(decoded.reason, 'bad-image')
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nGQAAAAASUVORK5CYII=', 'base64')
  assert.equal(sniffImage(png), 'image/png')
  const validPng = decodeImagePayload(png)
  assert.equal(validPng.ok, true)
  assert.equal(validPng.mime, 'image/png')
  assert.equal(decodeImagePayload('nonsense!!').ok, false)
  assert.equal(decodeImagePayload('data:image/png;base64,AAAA', { maxBytes: 1 }).reason, 'image-too-large')
  assert.equal(decodeImagePayload(null).reason, 'missing-image')
}
ok()

/* ---------------------------------------------------------------- */
/* 3. op=screen-ocr Host contract                                   */
/* ---------------------------------------------------------------- */

{
  const fake = {
    async recognize() { return { ok: true, text: '你好', confidence: 90, ms: 5 } },
  }
  const request = new Request('https://example.test/api/live2d-fatfish?op=screen-ocr', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ image: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nGQAAAAASUVORK5CYII=' }),
  })
  const response = await handleScreenOcrRequest(request, { ocr: fake })
  const body = await response.json()
  assert.equal(response.status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.text, '你好')
  assert.ok(body.bytes > 50, 'valid PNG bytes reach the OCR engine')

  const badImageRequest = new Request('https://example.test/', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ image: 'data:image/png;base64,AAAA' }),
  })
  const badImage = await handleScreenOcrRequest(badImageRequest, { ocr: fake })
  assert.equal(badImage.status, 400)
  assert.equal((await badImage.json()).reason, 'bad-image')

  const badJson = await handleScreenOcrRequest(new Request('https://example.test/', { method: 'POST', body: '{' }), { ocr: fake })
  assert.equal(badJson.status, 400)
  assert.equal((await badJson.json()).reason, 'invalid-json')

  const noImage = await handleScreenOcrRequest(new Request('https://example.test/', { method: 'POST', body: '{}' }), { ocr: fake })
  assert.equal(noImage.status, 400)
  assert.equal((await noImage.json()).reason, 'missing-image')

  const noEngine = await handleScreenOcrRequest(new Request('https://example.test/', { method: 'POST', body: '{}' }), {})
  assert.equal(noEngine.status, 503)
  assert.equal((await noEngine.json()).reason, 'ocr-unavailable')
}
ok()

console.log(`screen-ocr.test.mjs PASS · ${checks} sections`)
