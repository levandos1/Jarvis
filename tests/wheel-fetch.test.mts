import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { createServer } from 'http'
import type { AddressInfo } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { downloadResumable, formatTransferDetail, parsePep503Wheel } from '../src/main/wheel-fetch.ts'

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex').toUpperCase()
}

function makePayload(size: number): Buffer {
  const buf = Buffer.allocUnsafe(size)
  for (let i = 0; i < size; i++) buf[i] = (i * 31 + 17) & 0xff
  return buf
}

async function withServer(
  handler: (req: import('http').IncomingMessage, res: import('http').ServerResponse) => void,
  fn: (baseUrl: string) => Promise<void>
) {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  try {
    await fn(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

test('parsePep503Wheel matches version/channel/pyTag, decodes %2B, extracts sha256, resolves relative URLs', () => {
  const sha = '138c66dcd0ed2f07aafba3ed8b7958e2bed893694990e0b4b55b6b2b4a336aa6'
  const html = `
    <html><body>
      <a href="https://download-r2.pytorch.org/whl/cu128/torch-2.7.1%2Bcu128-cp310-cp310-win_amd64.whl#sha256=5174f02de8ca14df87c8e333c4c39cf3ce93a323c9d470d690301d110a053b3c">torch-2.7.1+cu128-cp310-cp310-win_amd64.whl</a>
      <a href="https://download-r2.pytorch.org/whl/cu128/torch-2.7.1%2Bcu128-cp311-cp311-win_amd64.whl#sha256=${sha}">torch-2.7.1+cu128-cp311-cp311-win_amd64.whl</a>
      <a href="../../cu124/torch-2.6.0%2Bcu124-cp312-cp312-win_amd64.whl#sha256=3313061c1fec4c7310cf47944e84513dcd27b6173b72a349bb7ca68d0ee6e9c0">torch-2.6.0+cu124-cp312-cp312-win_amd64.whl</a>
      <a href="torch-2.7.1%2Bcpu-cp311-cp311-win_amd64.whl">torch-2.7.1+cpu-cp311-cp311-win_amd64.whl</a>
    </body></html>
  `
  const cu128 = parsePep503Wheel(html, 'https://download.pytorch.org/whl/cu128/torch/', 'torch', '2.7.1', 'cu128', 'cp311')
  assert.deepEqual(cu128, {
    url: 'https://download-r2.pytorch.org/whl/cu128/torch-2.7.1%2Bcu128-cp311-cp311-win_amd64.whl',
    filename: 'torch-2.7.1+cu128-cp311-cp311-win_amd64.whl',
    sha256: sha.toUpperCase()
  })

  const rel = parsePep503Wheel(html, 'https://download.pytorch.org/whl/cu124/torch/', 'torch', '2.6.0', 'cu124', 'cp312')
  assert.equal(rel?.url, 'https://download.pytorch.org/whl/cu124/torch-2.6.0%2Bcu124-cp312-cp312-win_amd64.whl')
  assert.equal(rel?.filename, 'torch-2.6.0+cu124-cp312-cp312-win_amd64.whl')

  const cpu = parsePep503Wheel(html, 'https://download.pytorch.org/whl/cpu/torch/', 'torch', '2.7.1', 'cpu', 'cp311')
  assert.equal(cpu?.url, 'https://download.pytorch.org/whl/cpu/torch/torch-2.7.1%2Bcpu-cp311-cp311-win_amd64.whl')
  assert.equal(cpu?.sha256, undefined)

  assert.equal(
    parsePep503Wheel(html, 'https://download.pytorch.org/whl/cu128/torch/', 'torch', '2.9.9', 'cu128', 'cp311'),
    null
  )
})

test('formatTransferDetail formats MB and speed cleanly', () => {
  assert.equal(
    formatTransferDetail('PyTorch (cu128)', 1245 * 1024 * 1024, 3121 * 1024 * 1024, 1.14 * 1024 * 1024),
    'PyTorch (cu128): 1245 / 3121 МБ · 1.1 МБ/с'
  )
  assert.equal(formatTransferDetail('F5-TTS v2', 12.4 * 1024 * 1024, 0, 0), 'F5-TTS v2: 12.4 МБ')
})

test('downloadResumable downloads in parallel chunks, verifies sha256, and cleans meta', async () => {
  const payload = makePayload(64 * 1024 * 5 + 1234)
  const expectedHash = sha256(payload)
  const tmp = mkdtempSync(join(tmpdir(), 'jarvis-wf-ok-'))
  try {
    let rangeReqs = 0
    await withServer(
      (req, res) => {
        const range = req.headers.range
        if (range) {
          const m = /^bytes=(\d+)-(\d+)$/.exec(range)
          if (m) {
            rangeReqs++
            const s = Number(m[1])
            const e = Number(m[2])
            const slice = payload.subarray(s, e + 1)
            res.writeHead(206, {
              'Content-Range': `bytes ${s}-${e}/${payload.length}`,
              'Content-Length': String(slice.length),
              'Accept-Ranges': 'bytes'
            })
            res.end(slice)
            return
          }
        }
        res.writeHead(200, { 'Content-Length': String(payload.length) })
        res.end(payload)
      },
      async (baseUrl) => {
        const dest = join(tmp, 'file.whl')
        const updates: number[] = []
        const r = await downloadResumable({
          url: `${baseUrl}/file.whl`,
          dest,
          expectedSha256: expectedHash,
          concurrency: 4,
          chunkSize: 64 * 1024,
          onProgress: (p) => updates.push(p.received)
        })
        assert.equal(r.skipped, false)
        assert.equal(r.bytes, payload.length)
        assert.equal(sha256(readFileSync(dest)), expectedHash)
        assert.equal(existsSync(dest + '.part'), false)
        assert.equal(existsSync(dest + '.meta.json'), false)
        assert.ok(rangeReqs >= 7) // 1 probe + 6 chunks
        assert.equal(updates.at(-1), payload.length)
      }
    )
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('downloadResumable resumes after failure without re-fetching completed chunks', async () => {
  const chunkSize = 64 * 1024
  const payload = makePayload(chunkSize * 6 + 500)
  const expectedHash = sha256(payload)
  const tmp = mkdtempSync(join(tmpdir(), 'jarvis-wf-resume-'))
  try {
    let failTail = true
    const requestedChunkStarts: number[] = []
    await withServer(
      (req, res) => {
        const range = req.headers.range
        const m = range ? /^bytes=(\d+)-(\d+)$/.exec(range) : null
        if (!m) {
          res.writeHead(200, { 'Content-Length': String(payload.length) })
          res.end(payload)
          return
        }
        const s = Number(m[1])
        const e = Number(m[2])
        if (s === 0 && e === 0) {
          res.writeHead(206, { 'Content-Range': `bytes 0-0/${payload.length}`, 'Content-Length': '1' })
          res.end(payload.subarray(0, 1))
          return
        }
        if (!failTail) requestedChunkStarts.push(s)
        if (failTail && s >= chunkSize * 3) {
          res.writeHead(500)
          res.end('boom')
          return
        }
        const slice = payload.subarray(s, e + 1)
        res.writeHead(206, {
          'Content-Range': `bytes ${s}-${e}/${payload.length}`,
          'Content-Length': String(slice.length)
        })
        res.end(slice)
      },
      async (baseUrl) => {
        const dest = join(tmp, 'resume.whl')
        await assert.rejects(
          downloadResumable({
            url: `${baseUrl}/resume.whl`,
            dest,
            expectedSha256: expectedHash,
            concurrency: 1, // deterministic: chunks 0, 1, 2 complete before chunk 3 fails
            chunkSize,
            maxChunkRetries: 1
          })
        )
        assert.equal(existsSync(dest + '.part'), true)
        assert.equal(existsSync(dest + '.meta.json'), true)

        failTail = false
        const r = await downloadResumable({
          url: `${baseUrl}/resume.whl`,
          dest,
          expectedSha256: expectedHash,
          concurrency: 3,
          chunkSize,
          maxChunkRetries: 2
        })
        assert.equal(r.skipped, false)
        assert.equal(sha256(readFileSync(dest)), expectedHash)
        for (const doneStart of [0, chunkSize, chunkSize * 2]) {
          assert.equal(requestedChunkStarts.includes(doneStart), false, `chunk at ${doneStart} should not be re-fetched`)
        }
        assert.equal(existsSync(dest + '.meta.json'), false)
      }
    )
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('downloadResumable skips verified file with zero HTTP requests', async () => {
  const payload = makePayload(32 * 1024)
  const expectedHash = sha256(payload)
  const tmp = mkdtempSync(join(tmpdir(), 'jarvis-wf-skip-'))
  try {
    const dest = join(tmp, 'already.whl')
    writeFileSync(dest, payload)
    let hits = 0
    await withServer(
      (_req, res) => {
        hits++
        res.writeHead(500)
        res.end()
      },
      async (baseUrl) => {
        const r = await downloadResumable({
          url: `${baseUrl}/already.whl`,
          dest,
          expectedSha256: expectedHash,
          expectedBytes: payload.length
        })
        assert.equal(r.skipped, true)
        assert.equal(r.bytes, payload.length)
        assert.equal(hits, 0)
      }
    )
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('downloadResumable rejects sha256 mismatch and removes corrupt artifacts', async () => {
  const payload = makePayload(64 * 1024 * 3)
  const tmp = mkdtempSync(join(tmpdir(), 'jarvis-wf-badsha-'))
  try {
    await withServer(
      (req, res) => {
        const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '')
        if (!m) {
          res.writeHead(200, { 'Content-Length': String(payload.length) })
          res.end(payload)
          return
        }
        const s = Number(m[1])
        const e = Number(m[2])
        const slice = payload.subarray(s, e + 1)
        res.writeHead(206, {
          'Content-Range': `bytes ${s}-${e}/${payload.length}`,
          'Content-Length': String(slice.length)
        })
        res.end(slice)
      },
      async (baseUrl) => {
        const dest = join(tmp, 'bad.whl')
        await assert.rejects(
          downloadResumable({
            url: `${baseUrl}/bad.whl`,
            dest,
            expectedSha256: '0'.repeat(64),
            chunkSize: 64 * 1024,
            concurrency: 2
          }),
          /SHA-256 mismatch/
        )
        assert.equal(existsSync(dest), false)
        assert.equal(existsSync(dest + '.part'), false)
        assert.equal(existsSync(dest + '.meta.json'), false)
      }
    )
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('downloadResumable falls back to single stream when server ignores Range', async () => {
  const payload = makePayload(64 * 1024 * 3)
  const expectedHash = sha256(payload)
  const tmp = mkdtempSync(join(tmpdir(), 'jarvis-wf-single-'))
  try {
    await withServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Length': String(payload.length) })
        res.end(payload)
      },
      async (baseUrl) => {
        const dest = join(tmp, 'single.whl')
        const r = await downloadResumable({
          url: `${baseUrl}/single.whl`,
          dest,
          expectedSha256: expectedHash,
          chunkSize: 64 * 1024
        })
        assert.equal(r.skipped, false)
        assert.equal(sha256(readFileSync(dest)), expectedHash)
      }
    )
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('downloadResumable ignores compressed content-length on 200 OK probe', async () => {
  const { gzipSync } = await import('node:zlib')
  const plain = Buffer.from(JSON.stringify({ ok: true, data: 'hello world '.repeat(200) }), 'utf8')
  const gz = gzipSync(plain)
  const expectedHash = sha256(plain)
  const tmp = mkdtempSync(join(tmpdir(), 'jarvis-wf-gzip-'))
  try {
    await withServer(
      (_req, res) => {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Content-Encoding': 'gzip',
          'Content-Length': String(gz.length)
        })
        res.end(gz)
      },
      async (baseUrl) => {
        const dest = join(tmp, 'model.onnx.json')
        const r = await downloadResumable({
          url: `${baseUrl}/model.onnx.json`,
          dest,
          expectedSha256: expectedHash
        })
        assert.equal(r.bytes, plain.length)
        assert.equal(sha256(readFileSync(dest)), expectedHash)
      }
    )
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
