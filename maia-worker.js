/**
 * Maia3 Web Worker — runs ONNX inference off the main thread.
 *
 * Messages FROM main thread:
 *   { type: 'init', modelUrl, modelVersion, legacy? }   legacy: [{ url, version }]
 *   { type: 'download' }
 *   { type: 'inference', id, tokens, eloSelfs, eloOppos, batchSize, width? }
 *     width = values per square in `tokens` (default 12, Maia 3's board-only
 *     layout). The Blundermind 960 beta network also reads 97, 100 and 111
 *     (move history, clocks); see stoatEncodeFull in src/40-engines.js.
 *
 * One worker runs one model. The page starts a second worker for the 960 beta
 * network, so each model keeps its own session and its own cache entries.
 *
 * Messages TO main thread:
 *   { type: 'status', status, version? }   version: which stored copy is running
 *   { type: 'progress', progress }
 *   { type: 'error', message, id? }
 *   { type: 'inference-result', id, logitsMove, logitsValue }
 */

importScripts('/ort/ort.wasm.min.js')

const ORT = ort
ORT.env.wasm.wasmPaths = '/ort/'

// ── Storage layer: Cache API (primary) + IndexedDB (secondary) ───────────────
//
// Cache API is the primary store because browsers treat it as persistent by
// default for large assets and it survives storage-pressure eviction better
// than IndexedDB for origins without explicit persistent-storage permission.
// IndexedDB is kept as a fallback so existing cached copies still work.
//
// Cache name encodes the model version so stale caches are automatically
// bypassed when the version string changes (no manual invalidation needed).

const CACHE_NAME_PREFIX = 'maia-model-'   // + modelVersion, e.g. 'maia-model-3'

// ── Cache API helpers ─────────────────────────────────────────────────────────

async function getFromCacheApi(modelUrl, modelVersion) {
  if (typeof self.caches === 'undefined') return null
  try {
    const cache  = await self.caches.open(CACHE_NAME_PREFIX + modelVersion)
    const match  = await cache.match(modelUrl)
    if (!match) return null
    return await match.arrayBuffer()
  } catch (e) {
    return null
  }
}

async function storeInCacheApi(modelUrl, modelVersion, buffer) {
  if (typeof self.caches === 'undefined') return
  try {
    const cache    = await self.caches.open(CACHE_NAME_PREFIX + modelVersion)
    const response = new Response(buffer.slice(0), {   // slice = copy, keeps original intact
      headers: { 'Content-Type': 'application/octet-stream' }
    })
    await cache.put(modelUrl, response)
  } catch (e) {
    // Cache API unavailable or quota exceeded — IndexedDB copy is the fallback
  }
}

// ── IndexedDB storage (fallback / legacy) ─────────────────────────────────────

const DB_NAME = 'MaiaModels'
const STORE_NAME = 'models'
// Maia 3's entry keeps the key it always had, so existing installs still find
// their copy; any other model gets its own key. With one shared key, the 960
// beta worker would overwrite Maia's IndexedDB copy, and each worker's version
// check would then delete the other's.
function modelKey(version) {
  return /^stoat-/.test(version) ? 'model-' + version : 'maia-rapid-model'
}

function isCompatibleModelCache(data, expectedUrl, expectedVersion) {
  return data.url === expectedUrl && data.version === expectedVersion
}

function openDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1)
    request.onerror = () => reject(request.error)
    request.onsuccess = () => resolve(request.result)
    request.onupgradeneeded = (event) => {
      const db = event.target.result
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' })
      }
    }
  })
}

// `keep`: [{ url, version }] copies that are not the one asked for but must not
// be deleted as stale either (the older Maia 3 file, see 'init' below).
async function getFromIndexedDB(modelUrl, modelVersion, keep = []) {
  try {
    const db    = await openDB()
    const tx    = db.transaction([STORE_NAME], 'readonly')
    const store = tx.objectStore(STORE_NAME)

    const data = await new Promise((resolve, reject) => {
      const req = store.get(modelKey(modelVersion))
      req.onsuccess = () => resolve(req.result || null)
      req.onerror  = () => reject(req.error)
    })

    if (!data) return null

    if (!isCompatibleModelCache(data, modelUrl, modelVersion)) {
      if (keep.some(k => isCompatibleModelCache(data, k.url, k.version))) return null
      // Version mismatch — delete stale entry and report miss
      try {
        const rwTx = db.transaction([STORE_NAME], 'readwrite')
        rwTx.objectStore(STORE_NAME).delete(modelKey(modelVersion))
      } catch (_) {}
      return null
    }

    // Support both ArrayBuffer (current format) and Blob (legacy cache entries)
    const raw = data.data
    if (raw instanceof ArrayBuffer) return raw
    try { return await raw.arrayBuffer() } catch (e) { return null }
  } catch (e) {
    return null
  }
}

async function storeInIndexedDB(modelUrl, modelVersion, buffer) {
  try {
    const db    = await openDB()
    const tx    = db.transaction([STORE_NAME], 'readwrite')
    const store = tx.objectStore(STORE_NAME)

    await new Promise((resolve, reject) => {
      const req = store.put({
        id: modelKey(modelVersion),
        url: modelUrl,
        version: modelVersion,
        data: buffer,
        timestamp: Date.now(),
        size: buffer.byteLength,
      })
      req.onsuccess = () => resolve()
      req.onerror   = () => reject(req.error)
    })
  } catch (e) {
    // IndexedDB unavailable or quota exceeded
  }
}

// ── Unified cache read/write ──────────────────────────────────────────────────

async function getCachedModel(modelUrl, modelVersion, keep = []) {
  // 1. Try Cache API (primary — more persistent for large assets)
  const cacheBuffer = await getFromCacheApi(modelUrl, modelVersion)
  if (cacheBuffer) return cacheBuffer

  // 2. Fall back to IndexedDB (existing installs, or if Cache API is unavailable)
  const idbBuffer = await getFromIndexedDB(modelUrl, modelVersion, keep)
  if (idbBuffer) {
    // Opportunistically promote to Cache API so future loads use the faster path
    storeInCacheApi(modelUrl, modelVersion, idbBuffer).catch(() => {})
  }
  return idbBuffer
}

async function storeModel(modelUrl, modelVersion, buffer) {
  // Write to both stores in parallel; failures are silent (the other store is the safety net)
  await Promise.allSettled([
    storeInCacheApi(modelUrl, modelVersion, buffer),
    storeInIndexedDB(modelUrl, modelVersion, buffer),
  ])
}

// ── Older copies of the same network ─────────────────────────────────────────
//
// Until Dec 2026 Maia 3 shipped as maia3_simplified.onnx (version '3'): its
// weights stored as float16, 45.7 MB. It now ships as maia3-int8.onnx: the
// same weights stored at 8 bits, 23.4 MB, rebuilt to the same float16 network
// when the session loads. The two play alike (99.4% the same top move over
// 40,439 positions of Sep 2026 blitz; Stockfish finds no difference in the
// moves either picks), so whoever already stored the old file keeps running
// it: downloading again would cost them 23 MB for nothing, and their Maia
// bots would drop back to Flounder until they found the download button.
// The main thread names those older copies in 'init' as `legacy`.

async function getLegacyModel(legacy) {
  for (const l of legacy) {
    const buffer = await getCachedModel(l.url, l.version)
    if (buffer) return { buffer, version: l.version }
  }
  return null
}

// Once the current file is stored, an older copy only takes up disk.
async function dropLegacyCopies(legacy) {
  if (typeof self.caches === 'undefined') return
  await Promise.allSettled(legacy.map(l => self.caches.delete(CACHE_NAME_PREFIX + l.version)))
}

// A new version of the Stoat model replaces the older ones in both stores, so an
// old copy does not sit in the browser for ever. Only versions of the same
// family ('stoat-…') are dropped; Maia 3 ('3') never is.
async function dropOtherVersions(modelVersion) {
  const fam = /^stoat-/.test(modelVersion) ? 'stoat-' : null
  if (!fam) return
  try {
    if (typeof self.caches !== 'undefined') {
      for (const name of await self.caches.keys()) {
        if (name.startsWith(CACHE_NAME_PREFIX + fam) && name !== CACHE_NAME_PREFIX + modelVersion) {
          await self.caches.delete(name)
        }
      }
    }
  } catch (e) {}
  try {
    const db    = await openDB()
    const store = db.transaction([STORE_NAME], 'readwrite').objectStore(STORE_NAME)
    const keys  = await new Promise((resolve, reject) => {
      const req = store.getAllKeys()
      req.onsuccess = () => resolve(req.result || [])
      req.onerror   = () => reject(req.error)
    })
    for (const k of keys) {
      if (String(k).startsWith('model-' + fam) && k !== modelKey(modelVersion)) store.delete(k)
    }
  } catch (e) {}
}

// ── Worker state ─────────────────────────────────────────────────────────────

let session = null
let modelUrl = null
let modelVersion = null
let legacy = []

async function initSession(buffer) {
  session = await ORT.InferenceSession.create(buffer)
}

// ── Message handler ──────────────────────────────────────────────────────────

self.onmessage = async (e) => {
  const msg = e.data

  try {
    switch (msg.type) {
      case 'init': {
        modelUrl = msg.modelUrl
        modelVersion = msg.modelVersion
        legacy = Array.isArray(msg.legacy) ? msg.legacy : []
        postMessage({ type: 'status', status: 'loading' })

        const buffer = await getCachedModel(modelUrl, modelVersion, legacy)
        if (buffer) {
          await initSession(buffer)
          postMessage({ type: 'status', status: 'ready', version: modelVersion })
          dropLegacyCopies(legacy).catch(() => {})
          break
        }
        const old = await getLegacyModel(legacy)
        if (old) {
          await initSession(old.buffer)
          postMessage({ type: 'status', status: 'ready', version: old.version })
        } else {
          postMessage({ type: 'status', status: 'no-cache' })
        }
        break
      }

      case 'download': {
        postMessage({ type: 'status', status: 'downloading' })
        postMessage({ type: 'progress', progress: 0 })
        const response = await fetch(modelUrl)
        if (!response.ok) throw new Error('Failed to fetch model')

        let buffer

        if (response.body && typeof response.body.getReader === 'function') {
          const reader = response.body.getReader()
          const contentLength = +(response.headers.get('Content-Length') || 0)
          const chunks = []
          let receivedLength = 0
          let lastReportedProgress = 0

          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            chunks.push(value)
            receivedLength += value.length

            if (contentLength > 0) {
              const currentProgress = Math.floor(
                (receivedLength / contentLength) * 100,
              )
              if (currentProgress >= lastReportedProgress + 10) {
                postMessage({ type: 'progress', progress: currentProgress })
                lastReportedProgress = currentProgress
              }
            }
          }

          buffer = new Uint8Array(receivedLength)
          let position = 0
          for (const chunk of chunks) {
            buffer.set(chunk, position)
            position += chunk.length
          }
        } else {
          buffer = new Uint8Array(await response.arrayBuffer())
        }

        await storeModel(modelUrl, modelVersion, buffer.buffer)
        dropLegacyCopies(legacy).catch(() => {})
        dropOtherVersions(modelVersion).catch(() => {})
        await initSession(buffer.buffer)
        postMessage({ type: 'progress', progress: 100 })
        postMessage({ type: 'status', status: 'ready', version: modelVersion })
        break
      }

      case 'inference': {
        if (!session) {
          postMessage({
            type: 'error',
            message: 'Model not initialized',
            id: msg.id,
          })
          return
        }

        const { id, tokens, eloSelfs, eloOppos, batchSize } = msg
        const width = msg.width || 12

        const feeds = {
          tokens: new ORT.Tensor('float32', new Float32Array(tokens), [
            batchSize,
            64,
            width,
          ]),
          elo_self: new ORT.Tensor('float32', new Float32Array(eloSelfs), [
            batchSize,
          ]),
          elo_oppo: new ORT.Tensor('float32', new Float32Array(eloOppos), [
            batchSize,
          ]),
        }

        const result = await session.run(feeds)

        const logitsMove = new Float32Array(result.logits_move.data)
        const logitsValue = new Float32Array(result.logits_value.data)

        postMessage(
          {
            type: 'inference-result',
            id,
            logitsMove: logitsMove.buffer,
            logitsValue: logitsValue.buffer,
          },
          [logitsMove.buffer, logitsValue.buffer],
        )
        break
      }
    }
  } catch (err) {
    postMessage({
      type: 'error',
      message: err.message || 'Unknown worker error',
      id: msg.id,
    })
  }
}
