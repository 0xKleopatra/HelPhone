// @vitest-environment node
/**
 * #1076: server/index.ts is a thin composition root over server/bootstrap/,
 * registers exactly one SIGTERM handler, and boots under the documented
 * `node --experimental-strip-types server/index.ts` start command.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect, createServer } from 'node:net'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { registerShutdown, resetShutdownForTests } from '../server/bootstrap/shutdown.ts'
import { resolveSourcePath } from '../server/bootstrap/sourceResolution.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const quietLog = { log: () => {}, error: () => {} }

afterEach(() => resetShutdownForTests())

describe('composition root (#1076)', () => {
  it('keeps server/index.ts under 100 lines and documents the middleware order', () => {
    const source = readFileSync(new URL('../server/index.ts', import.meta.url), 'utf8')
    expect(source.split('\n').length).toBeLessThan(100)
    expect(source).toContain('Middleware order invariant')
    for (const module of ['middleware', 'routes', 'realtime', 'indexer', 'snapshots', 'shutdown']) {
      expect(existsSync(new URL(`../server/bootstrap/${module}.ts`, import.meta.url))).toBe(true)
      expect(source).toContain(`./bootstrap/${module}.ts`)
    }
  })

  it('has retired the server/index.js twin (ADR-027)', () => {
    expect(existsSync(new URL('../server/index.js', import.meta.url))).toBe(false)
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    expect(pkg.scripts.server).toBe('node --experimental-strip-types server/index.ts')
  })

  it('resolves bundler-style specifiers to the .ts source, never inside node_modules', () => {
    const parent = `${ROOT}server/index.ts`
    expect(resolveSourcePath('./routes/dispatch.js', parent)).toBe(`${ROOT}server/routes/dispatch.ts`)
    // A file that exists as written is left to Node (twins keep resolving as before).
    expect(resolveSourcePath('./routes/health.js', parent)).toBeNull()
    expect(resolveSourcePath('express', parent)).toBeNull()
    expect(resolveSourcePath('./lib/express', `${ROOT}server/node_modules/express/index.js`)).toBeNull()
  })
})

describe('shared shutdown path (#1076, #758)', () => {
  it('registers exactly one SIGTERM handler however often it is called', () => {
    const before = process.listenerCount('SIGTERM')
    const first = registerShutdown({ exit: () => {}, log: quietLog })
    const second = registerShutdown({ exit: () => {}, log: quietLog })
    expect(process.listenerCount('SIGTERM')).toBe(before + 1)
    expect(second).toBe(first)
    resetShutdownForTests()
    expect(process.listenerCount('SIGTERM')).toBe(before)
  })

  it('drains WebSockets first, then runs the steps in order, and exits once', async () => {
    const order = []
    const exits = []
    const shutdown = registerShutdown({
      deployManager: { initiateGracefulDrain: async () => order.push('drain') },
      steps: [
        { name: 'timers', run: () => order.push('timers') },
        { name: 'realtime', run: async () => order.push('realtime') },
      ],
      exit: (code) => exits.push(code),
      log: quietLog,
    })
    await Promise.all([shutdown('SIGTERM'), shutdown('SIGTERM')])
    expect(order).toEqual(['drain', 'timers', 'realtime'])
    expect(exits).toEqual([0])
  })

  it('keeps shutting down when a step fails, and exits non-zero', async () => {
    const order = []
    const exits = []
    const shutdown = registerShutdown({
      steps: [
        { name: 'broken', run: () => { throw new Error('boom') } },
        { name: 'after', run: () => order.push('after') },
      ],
      exit: (code) => exits.push(code),
      log: quietLog,
    })
    await shutdown('SIGTERM')
    expect(order).toEqual(['after'])
    expect(exits).toEqual([1])
  })
})

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

/**
 * Plain HTTP GET over a raw socket. The vitest setup runs MSW, which
 * intercepts fetch/http and mocks `/health`; a raw socket reaches the server.
 * The response is read up to Content-Length: keepAliveMiddleware advertises
 * keep-alive even to a `Connection: close` client, so the socket stays open.
 */
function get(port, path) {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1')
    let raw = ''
    const finish = (result, err) => {
      socket.destroy()
      if (err) reject(err)
      else resolve(result)
    }
    socket.setEncoding('utf8')
    socket.on('connect', () => socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`))
    socket.on('error', (err) => finish(null, err))
    socket.on('data', (chunk) => {
      raw += chunk
      const split = raw.indexOf('\r\n\r\n')
      if (split < 0) return
      const head = raw.slice(0, split)
      const length = Number(/content-length:\s*(\d+)/i.exec(head)?.[1] ?? NaN)
      const body = raw.slice(split + 4)
      if (!Number.isFinite(length) || Buffer.byteLength(body) < length) return
      try {
        finish({ status: Number(head.split(' ')[1]), body: JSON.parse(body) })
      } catch {
        finish(null, new Error(`unparseable response for ${path}: ${raw.slice(0, 200)}`))
      }
    })
  })
}

async function waitFor(port, path, deadline) {
  for (;;) {
    try {
      return await get(port, path)
    } catch (err) {
      if (Date.now() > deadline) throw err
      await new Promise((r) => setTimeout(r, 250))
    }
  }
}

describe('boot smoke test (#1076)', () => {
  it('boots with the start command, serves the probes, and drains on SIGTERM', async () => {
    const port = await freePort()
    const child = spawn(process.execPath, ['--experimental-strip-types', 'server/index.ts'], {
      cwd: ROOT,
      env: { ...process.env, PORT: String(port), NODE_ENV: 'test', DATABASE_URL: '', REDIS_URL: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    child.stdout.on('data', (chunk) => (output += chunk))
    child.stderr.on('data', (chunk) => (output += chunk))
    const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)))

    try {
      await waitFor(port, '/health/live', Date.now() + 45_000)

      const probes = Object.fromEntries(
        await Promise.all(
          ['/health/live', '/health/ready', '/healthz', '/readyz', '/health', '/zk/health', '/health/dispatch'].map(
            async (path) => [path, await get(port, path)],
          ),
        ),
      )
      expect(probes['/health/live']).toEqual({ status: 200, body: { status: 'ok' } })
      expect([200, 503]).toContain(probes['/health/ready'].status)
      expect(probes['/healthz'].status).toBe(200)
      expect(probes['/healthz'].body.alive).toBe(true)
      // Not ready until migrations are applied and the indexer has caught up.
      expect(probes['/readyz'].status).toBe(503)
      expect(probes['/readyz'].body.status).toBe('NOT_READY')
      for (const path of ['/health', '/zk/health']) {
        expect(probes[path].status).toBe(200)
        expect(Object.keys(probes[path].body).sort()).toEqual(['compression', 'pool', 'ready', 'status'])
      }
      expect(probes['/health/dispatch'].body.bounds).toEqual({ critical: 0, high: 10_000, normal: 5_000, low: 1_000 })

      // Every response used to fail with "Cannot set headers after they are sent".
      expect(output).not.toContain('Cannot set headers')

      child.kill('SIGTERM')
      expect(await exited).toBe(0)
      expect(output.match(/\[shutdown\] SIGTERM received/g)).toHaveLength(1)
      expect(output).toContain('[shutdown] complete')
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL')
    }
  }, 90_000)

  it('refuses to boot when public/config.json has an invalid dispatch bound (#1077)', async () => {
    // dispatchConfig reads public/config.json relative to the working directory.
    const cwd = mkdtempSync(join(tmpdir(), 'hp-bad-config-'))
    mkdirSync(join(cwd, 'public'))
    writeFileSync(join(cwd, 'public', 'config.json'), JSON.stringify({ dispatch: { bounds: { high: -5 } } }))
    const child = spawn(process.execPath, ['--experimental-strip-types', join(ROOT, 'server/index.ts')], {
      cwd,
      env: { ...process.env, PORT: String(await freePort()), NODE_ENV: 'test' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    child.stdout.on('data', (chunk) => (output += chunk))
    child.stderr.on('data', (chunk) => (output += chunk))
    const code = await new Promise((resolve) => child.once('exit', resolve))
    expect(code).not.toBe(0)
    expect(output).toContain('DispatchConfigError')
    expect(output).toContain('dispatch.bounds.high must be greater than 0')
  }, 60_000)
})
