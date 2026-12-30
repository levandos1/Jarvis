import { spawn, ChildProcess } from 'child_process'
import { randomBytes } from 'crypto'
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { createServer } from 'net'
import { app } from 'electron'
import { EventEmitter } from 'events'
import { dataDir } from './store'
import { logDir } from './log'

export type CloneState = 'off' | 'starting' | 'ready' | 'error'

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as any).port
      s.close(() => resolve(port))
    })
    s.on('error', reject)
  })
}

/**
 * Optional local GPU/CPU voice engine (F5-TTS_RUSSIAN v2 + RUAccent) running as a Python sidecar.
 * Layout, first match wins:
 *   <userData>/clone/{venv, f5_server.py, f5_ru/model_v2.safetensors, refs}  — installed copy (install-f5.ps1)
 *   <app>/voice/{.venv, f5_server.py, f5_ru/model_v2.safetensors, dataset|ref} — development checkout
 */
export class F5Sidecar extends EventEmitter {
  state: CloneState = 'off'
  private proc: ChildProcess | null = null
  private port = 0
  private starting: Promise<void> | null = null
  lastError = ''
  lastUsed = Date.now()
  private idleTimer: NodeJS.Timeout | null = null
  private failCooldownUntil = 0
  private stopGen = 0
  private authToken = ''
  idleMinutes = 10

  paths() {
    const user = join(dataDir(), 'clone')
    if (app.isPackaged) {
      return {
        python: join(user, 'venv', 'Scripts', 'python.exe'),
        script: join(user, 'f5_server.py'),
        refs: join(user, 'refs')
      }
    }
    const dev = join(app.getAppPath(), 'voice')
    const pick = (a: string, b: string) => (existsSync(a) ? a : b)
    const hasWav = (dir: string) => {
      try {
        return existsSync(dir) && readdirSync(dir).some((f) => f.endsWith('.wav'))
      } catch {
        return false
      }
    }
    const userF5 = join(user, 'f5_server.py')
    const userF5Model = join(user, 'f5_ru', 'model_v2.safetensors')
    const devF5 = join(dev, 'f5_server.py')
    const devF5Model = join(dev, 'f5_ru', 'model_v2.safetensors')
    const devRefs = hasWav(join(dev, 'dataset')) ? join(dev, 'dataset') : join(dev, 'ref')
    if (existsSync(userF5) && existsSync(userF5Model)) {
      return {
        python: pick(join(user, 'venv', 'Scripts', 'python.exe'), join(dev, '.venv', 'Scripts', 'python.exe')),
        script: userF5,
        refs: hasWav(join(user, 'refs')) ? join(user, 'refs') : devRefs
      }
    }
    if (existsSync(devF5) && existsSync(devF5Model)) {
      return {
        python: pick(join(dev, '.venv', 'Scripts', 'python.exe'), join(user, 'venv', 'Scripts', 'python.exe')),
        script: devF5,
        refs: hasWav(devRefs) ? devRefs : join(user, 'refs')
      }
    }
    return {
      python: join(user, 'venv', 'Scripts', 'python.exe'),
      script: userF5,
      refs: join(user, 'refs')
    }
  }

  available(): boolean {
    const p = this.paths()
    try {
      const userClone = join(dataDir(), 'clone')
      if (p.script.startsWith(userClone) && !existsSync(join(userClone, '.f5-installed.json'))) return false
      const voiceRoot = join(p.script, '..')
      return (
        existsSync(p.python) &&
        existsSync(p.script) &&
        existsSync(join(voiceRoot, 'f5_ru', 'model_v2.safetensors')) &&
        existsSync(join(voiceRoot, 'f5_ru', 'vocab.txt')) &&
        existsSync(p.refs) &&
        readdirSync(p.refs).some((f) => f.endsWith('.wav'))
      )
    } catch {
      return false
    }
  }

  isCudaReady(): boolean {
    const marker = join(dataDir(), 'clone', '.f5-installed.json')
    if (!existsSync(marker)) return true // dev checkout
    try {
      const meta = JSON.parse(readFileSync(marker, 'utf8')) as { cudaAvailable?: boolean }
      return Boolean(meta.cudaAvailable)
    } catch {
      return false
    }
  }

  private syncBundledFiles() {
    if (!app.isPackaged) return
    const srcDir = join(process.resourcesPath, 'voice')
    const dstDir = join(dataDir(), 'clone')
    if (!existsSync(dstDir)) return
    const syncFile = (src: string, dst: string) => {
      try {
        if (!existsSync(src)) return
        const srcBuf = readFileSync(src)
        if (!existsSync(dst) || !readFileSync(dst).equals(srcBuf)) {
          mkdirSync(join(dst, '..'), { recursive: true })
          copyFileSync(src, dst)
        }
      } catch {}
    }
    for (const name of ['f5_server.py', 'pronunciation.json', join('f5_ru', 'vocab.txt')]) {
      syncFile(join(srcDir, name), join(dstDir, name))
    }
    const dstRefs = join(dstDir, 'refs')
    const hasDstWav = existsSync(dstRefs) && readdirSync(dstRefs).some((f) => f.endsWith('.wav'))
    if (!hasDstWav) {
      const srcRefs = existsSync(join(srcDir, 'ref', 'ref_01.wav')) ? join(srcDir, 'ref') : join(srcDir, 'dataset')
      for (const name of ['ref_01.wav', 'metadata.json']) {
        syncFile(join(srcRefs, name), join(dstRefs, name))
      }
    }
  }

  /** Kill engines left over from a previous (crashed / force-closed) run — asynchronously so the UI never freezes. */
  private killStale(): Promise<void> {
    return new Promise((resolve) => {
      try {
        const child = spawn(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'f5_server\\.py' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
          ],
          { windowsHide: true, stdio: 'ignore' }
        )
        const timer = setTimeout(() => {
          try {
            child.kill()
          } catch {}
          resolve()
        }, 6000)
        child.once('close', () => {
          clearTimeout(timer)
          resolve()
        })
        child.once('error', () => {
          clearTimeout(timer)
          resolve()
        })
      } catch {
        resolve()
      }
    })
  }

  private set(state: CloneState) {
    this.state = state
    this.emit('state', state)
  }

  ensure(): Promise<void> {
    this.lastUsed = Date.now()
    if (this.state === 'ready' && this.proc) return Promise.resolve()
    if (this.starting) return this.starting
    if (this.state === 'error' && Date.now() < this.failCooldownUntil) {
      return Promise.reject(new Error(this.lastError || 'voice clone failed recently'))
    }
    const p = this.start().finally(() => {
      if (this.starting === p) this.starting = null
    })
    this.starting = p
    return p
  }

  private async start() {
    const gen = this.stopGen
    if (!this.available()) throw new Error('voice clone is not installed')
    this.set('starting')
    this.lastError = ''
    this.syncBundledFiles()
    this.port = await freePort()
    this.authToken = randomBytes(24).toString('hex')
    const p = this.paths()
    await this.killStale()
    if (gen !== this.stopGen) throw new Error('clone engine start cancelled')
    const userClone = join(dataDir(), 'clone')
    const env: NodeJS.ProcessEnv = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
    if (p.script.startsWith(userClone)) {
      const cacheRoot = join(userClone, '.cache')
      const hfHome = join(cacheRoot, 'huggingface')
      env.HF_HOME = hfHome
      env.HUGGINGFACE_HUB_CACHE = join(hfHome, 'hub')
      env.TORCH_HOME = join(cacheRoot, 'torch')
      env.XDG_CACHE_HOME = cacheRoot
    }
    env.F5_AUTH_TOKEN = this.authToken
    const proc = spawn(
      p.python,
      [p.script, '--refs', p.refs, '--port', String(this.port), '--parent', String(process.pid)],
      {
        windowsHide: true,
        env
      }
    )
    this.proc = proc
    let log = ''
    const logFile = join(logDir(), 'clone.log')
    mkdirSync(logDir(), { recursive: true })
    const logStream = createWriteStream(logFile, { flags: 'w', encoding: 'utf8' })
    logStream.on('error', () => {})
    logStream.write(`# ${new Date().toISOString()} ${p.python} ${p.script} --refs ${p.refs} --port ${this.port}\n`)
    const onData = (d: Buffer) => {
      log = (log + d.toString()).slice(-6000)
      logStream.write(d)
    }
    proc.stdout?.on('data', onData)
    proc.stderr?.on('data', onData)
    proc.on('error', (e) => {
      log += String(e)
      logStream.end()
      if (this.proc === proc) this.proc = null
      if (gen === this.stopGen && !this.lastError) this.lastError = String(e)
    })
    // 'close' fires after the stdio streams are drained, so the log really contains the failure reason
    proc.on('close', (code) => {
      logStream.end()
      if (this.proc !== proc || gen !== this.stopGen) return
      this.proc = null
      if (this.state !== 'off' && this.state !== 'ready') {
        const tail = log.split('\n').map((l) => l.trim()).filter((l) => l && !/FutureWarning|weights_only|torch\.load/.test(l)).slice(-4).join(' | ')
        this.lastError = `exit code ${code}: ${tail || 'no output'} (see ${logFile})`
        this.failCooldownUntil = Date.now() + 15_000
        this.set('error')
      } else if (this.state === 'ready') {
        this.lastError = `engine stopped (code ${code})`
        this.failCooldownUntil = Date.now() + 15_000
        this.set('error')
      }
    })
    const t0 = Date.now()
    while (Date.now() - t0 < 240_000) {
      if (gen !== this.stopGen) throw new Error('clone engine start cancelled')
      if (!this.proc) {
        await new Promise((r) => setTimeout(r, 300)) // let the 'close' handler fill lastError
        throw new Error('clone engine exited: ' + this.lastError)
      }
      try {
        const r = await fetch(`http://127.0.0.1:${this.port}/health`, { signal: AbortSignal.timeout(1500) })
        if (gen !== this.stopGen) throw new Error('clone engine start cancelled')
        if (r.ok) {
          this.failCooldownUntil = 0
          this.set('ready')
          this.armIdle()
          return
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 1000))
    }
    this.stop()
    this.lastError = 'clone engine start timeout'
    this.failCooldownUntil = Date.now() + 15_000
    this.set('error')
    throw new Error('clone engine start timeout')
  }

  /** Free ~1.7 GB RAM + ~4.5 GB VRAM when the voice has not been used for a while (it reloads on demand). */
  private armIdle() {
    if (this.idleTimer) clearInterval(this.idleTimer)
    this.idleTimer = setInterval(() => {
      if (this.state !== 'ready' || !this.idleMinutes) return
      if (Date.now() - this.lastUsed > this.idleMinutes * 60_000) {
        console.log('[clone] unloading idle voice engine')
        this.stop()
      }
    }, 30_000)
  }

  async synth(text: string, lang: 'ru' | 'en', speed = 1): Promise<Buffer> {
    this.lastUsed = Date.now()
    await this.ensure()
    const res = await fetch(`http://127.0.0.1:${this.port}/tts`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(this.authToken ? { authorization: `Bearer ${this.authToken}` } : {})
      },
      body: JSON.stringify({ text, lang, speed }),
      signal: AbortSignal.timeout(60_000)
    })
    if (!res.ok) throw new Error('f5: ' + (await res.text()).slice(0, 200))
    return Buffer.from(await res.arrayBuffer())
  }

  stop() {
    this.stopGen++
    this.starting = null
    if (this.idleTimer) clearInterval(this.idleTimer)
    this.idleTimer = null
    this.failCooldownUntil = 0
    this.set('off')
    try {
      this.proc?.kill()
    } catch {}
    this.proc = null
  }
}
