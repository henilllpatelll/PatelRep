// D3.3 egress policy + proxy (unit + local integration; no internet: resolution and upstream dial are injected).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { decideConnect, decideResolution, isPublicAddress, normalizeHost, parseAuthority, parseClientHelloSni, PROFILES } from '../runtime/egress-policy.mjs'

/** Minimal synthetic TLS ClientHello with an SNI (structure per RFC 8446 section 4.1.2; no real handshake). */
export function clientHello(host) {
  const name = Buffer.from(host, 'latin1')
  const sni = Buffer.concat([Buffer.from([0x00, 0x00]), u16(name.length + 5), u16(name.length + 3), Buffer.from([0x00]), u16(name.length), name])
  const body = Buffer.concat([Buffer.from([0x03, 0x03]), Buffer.alloc(32, 7), Buffer.from([0x00]), u16(2), Buffer.from([0x13, 0x01]), Buffer.from([0x01, 0x00]), u16(sni.length), sni])
  const hs = Buffer.concat([Buffer.from([0x01, 0x00, body.length >> 8, body.length & 255]), body])
  return Buffer.concat([Buffer.from([0x16, 0x03, 0x01]), u16(hs.length), hs])
}
function u16(n) { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b }
import { startEgressProxy } from '../runtime/egress-proxy.mjs'
import { closeChild, MAX_PROTOCOL_LINE, takeLines } from '../runtime/egress-proxy-process.mjs'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

test('host normalization: case, one trailing dot; IP literals in every form are refused', () => {
  assert.deepEqual(normalizeHost('API.Anthropic.COM.'), { ok: true, host: 'api.anthropic.com' })
  for (const h of ['127.0.0.1', '2130706433', '0x7f.0.0.1', '0177.0.0.1', '127.1', '[::1]', '::ffff:127.0.0.1', '10.0.2.2', '0x7f000001']) assert.equal(normalizeHost(h).ok, false, h)
  for (const h of ['', 'a..b', '-a.com', 'a_b.com', 'a.com..', 'x'.repeat(64) + '.com', 'exa mple.com']) assert.equal(normalizeHost(h).ok, false, h)
})

test('authority parsing refuses userinfo, paths, brackets and bad ports', () => {
  assert.deepEqual(parseAuthority('api.anthropic.com:443'), { ok: true, host: 'api.anthropic.com', port: 443 })
  for (const t of ['user@api.anthropic.com:443', 'api.anthropic.com/x:443', '[::1]:443', 'api.anthropic.com', 'api.anthropic.com:0', 'api.anthropic.com:99999', 'api.anthropic.com:+443', 'api.anthropic.com: 443']) assert.equal(parseAuthority(t).ok, false, t)
})

test('public-address classification blocks loopback, LAN, link-local, CGNAT, WSL/Docker ranges, metadata, mapped and NAT64 forms', () => {
  for (const a of ['127.0.0.1', '10.10.0.5', '172.26.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '198.18.0.1', '::1', '::', 'fe80::1', 'fc00::1', 'fd12::1', '::ffff:10.0.0.1', '::ffff:160.79.104.10', '::ffff:a00:1', '0:0:0:0:0:ffff:7f00:1', '64:ff9b::a00:1', 'ff02::1']) assert.equal(isPublicAddress(a), false, a)
  for (const a of ['160.79.104.10', '34.36.57.103', '2607:6bc0::10']) assert.equal(isPublicAddress(a), true, a)
  assert.equal(isPublicAddress('not-an-ip'), false)
})

test('CONNECT decisions: exact allow-list per profile, 443 only, CONNECT only', () => {
  assert.equal(decideConnect({ method: 'CONNECT', target: 'api.anthropic.com:443', profile: 'runtime' }).allow, true)
  assert.equal(decideConnect({ method: 'CONNECT', target: 'claude.ai:443', profile: 'runtime' }).code, 'EGRESS.HOST_NOT_ALLOWLISTED')
  assert.equal(decideConnect({ method: 'CONNECT', target: 'claude.ai:443', profile: 'login' }).allow, true)
  assert.equal(decideConnect({ method: 'CONNECT', target: 'evil.api.anthropic.com:443', profile: 'runtime' }).code, 'EGRESS.HOST_NOT_ALLOWLISTED')
  assert.equal(decideConnect({ method: 'CONNECT', target: 'api.anthropic.com.evil.com:443', profile: 'runtime' }).code, 'EGRESS.HOST_NOT_ALLOWLISTED')
  assert.equal(decideConnect({ method: 'CONNECT', target: 'api.anthropic.com:80', profile: 'runtime' }).code, 'EGRESS.PORT_NOT_ALLOWED')
  assert.equal(decideConnect({ method: 'GET', target: 'http://api.anthropic.com/', profile: 'runtime' }).code, 'EGRESS.METHOD_NOT_ALLOWED')
  assert.equal(decideConnect({ method: 'CONNECT', target: '160.79.104.10:443', profile: 'runtime' }).code, 'EGRESS.IP_LITERAL')
  assert.equal(decideConnect({ method: 'CONNECT', target: 'api.anthropic.com:443', profile: 'nope' }).code, 'EGRESS.PROFILE_UNKNOWN')
  for (const h of ['github.com', 'registry.npmjs.org', 'statsig.anthropic.com', 'downloads.claude.ai', 'mcp-proxy.anthropic.com']) assert.equal(PROFILES.runtime.hosts.includes(h), false, `${h} must not be reachable at runtime`)
})

test('DNS rebinding: one non-public answer in the set denies the whole name', () => {
  assert.equal(decideResolution([{ address: '160.79.104.10', family: 4 }, { address: '127.0.0.1', family: 4 }]).code, 'EGRESS.RESOLVED_TO_NON_PUBLIC')
  assert.equal(decideResolution([]).code, 'EGRESS.RESOLUTION_EMPTY')
  assert.deepEqual(decideResolution([{ address: '160.79.104.10', family: 4 }]), { allow: true, address: '160.79.104.10', family: 4 })
})

async function withProxy(fn, { answers = [{ address: '160.79.104.10', family: 4 }], limits } = {}) {
  const echo = net.createServer((s) => s.pipe(s)); await new Promise((r) => echo.listen(0, '127.0.0.1', r))
  const decisions = []; const dialed = []
  const proxy = await startEgressProxy({ profile: 'runtime', lookup: (h, cb) => cb(null, answers), connect: (o) => { dialed.push(o.host); return net.connect({ host: '127.0.0.1', port: echo.address().port }) }, onDecision: (d) => decisions.push(d), limits })
  try { await fn({ port: proxy.port, decisions, dialed, proxy }) } finally { await proxy.close(); echo.close() }
}
function talk(port, data, { wait = 300 } = {}) {
  return new Promise((resolve) => { const s = net.connect(port, '127.0.0.1'); let out = ''; s.on('data', (d) => { out += d }); s.on('error', () => {}); s.on('connect', () => s.write(data)); setTimeout(() => { s.destroy(); resolve(out) }, wait) })
}

test('proxy: allowed CONNECT dials the VETTED address (never re-resolves) and relays bytes', async () => {
  await withProxy(async ({ port, dialed }) => {
    const s = net.connect(port, '127.0.0.1'); let out = ''
    await new Promise((r) => s.on('connect', r)); s.on('data', (d) => { out += d })
    s.write('CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n')
    await new Promise((r) => setTimeout(r, 150)); assert.match(out, /^HTTP\/1\.1 200/)
    s.write(clientHello('api.anthropic.com')); s.write('ping'); await new Promise((r) => setTimeout(r, 150)); assert.ok(out.endsWith('ping'), 'hello + data relayed after SNI check'); s.destroy()
    assert.deepEqual(dialed, ['160.79.104.10'])
  })
})

test('proxy refuses: unlisted host, plain HTTP, early tunnel data, oversize headers, rebinding answers; logs no payload', async () => {
  await withProxy(async ({ port, decisions }) => {
    assert.match(await talk(port, 'CONNECT github.com:443 HTTP/1.1\r\n\r\n'), /^HTTP\/1\.1 403/)
    assert.match(await talk(port, 'GET http://api.anthropic.com/ HTTP/1.1\r\nHost: x\r\n\r\n'), /^HTTP\/1\.1 405/)
    assert.match(await talk(port, 'CONNECT api.anthropic.com:443 HTTP/1.1\r\n\r\nSECRET-EARLY'), /^HTTP\/1\.1 400/)
    assert.match(await talk(port, `CONNECT api.anthropic.com:443 HTTP/1.1\r\nX: ${'a'.repeat(9000)}\r\n\r\n`), /^HTTP\/1\.1 431/)
    assert.ok(!JSON.stringify(decisions).includes('SECRET-EARLY'))
  })
  await withProxy(async ({ port, dialed }) => {
    assert.match(await talk(port, 'CONNECT api.anthropic.com:443 HTTP/1.1\r\n\r\n'), /^HTTP\/1\.1 403/)
    assert.deepEqual(dialed, [])
  }, { answers: [{ address: '10.10.0.1', family: 4 }] })
})

test('proxy binds loopback only and enforces the per-tunnel byte budget', async () => {
  await withProxy(async ({ proxy, port, decisions }) => {
    assert.equal(proxy.server.address().address, '127.0.0.1')
    const s = net.connect(port, '127.0.0.1'); await new Promise((r) => s.on('connect', r)); s.on('error', () => {}); s.on('data', () => {})
    s.write('CONNECT api.anthropic.com:443 HTTP/1.1\r\n\r\n'); await new Promise((r) => setTimeout(r, 100))
    s.write(clientHello('api.anthropic.com')); s.write(Buffer.alloc(4096)); await new Promise((r) => setTimeout(r, 200))
    assert.ok(decisions.some((d) => d.code === 'EGRESS.TUNNEL_BYTE_BUDGET'))
    s.destroy()
  }, { limits: { maxTunnelBytes: 1024 } })
})

test('remediation: IPv4 is preferred among vetted answers; a client that leaves during resolution frees its slot and is never dialled', async () => {
  assert.deepEqual(decideResolution([{ address: '2607:6bc0::10', family: 6 }, { address: '160.79.104.10', family: 4 }]), { allow: true, address: '160.79.104.10', family: 4 })
  const dialed = []; let release
  const proxy = await startEgressProxy({ profile: 'runtime', lookup: (h, cb) => { release = () => cb(null, [{ address: '160.79.104.10', family: 4 }]) }, connect: (o) => { dialed.push(o.host); return net.connect({ host: '127.0.0.1', port: 9 }) }, limits: { maxTunnels: 1 } })
  try {
    const s = net.connect(proxy.port, '127.0.0.1'); s.on('error', () => {})
    await new Promise((r) => s.on('connect', r)); s.write('CONNECT api.anthropic.com:443 HTTP/1.1\r\n\r\n')
    await new Promise((r) => setTimeout(r, 100)); s.destroy(); await new Promise((r) => setTimeout(r, 100))
    release(); await new Promise((r) => setTimeout(r, 100))
    assert.deepEqual(dialed, []); assert.equal(proxy.stats().tunnels, 0, 'slot released')
  } finally { await proxy.close() }
})

test('security S7: SNI must equal the allow-listed CONNECT host; fronting, non-TLS and missing SNI are refused; profile switch closes tunnels', async () => {
  assert.equal(parseClientHelloSni(clientHello('API.Anthropic.com.')).sni, 'api.anthropic.com')
  assert.equal(parseClientHelloSni(clientHello('x').subarray(0, 10)).complete, false)
  assert.equal(parseClientHelloSni(Buffer.from('GET / HTTP/1.1\r\n\r\n')).code, 'EGRESS.NOT_TLS')
  assert.equal(parseClientHelloSni(Buffer.from([0x16, 0x03, 0x01, 0x00, 0x04, 0x02, 0, 0, 0])).code, 'EGRESS.NOT_CLIENT_HELLO')
  for (const [payload, code] of [[clientHello('attacker-fronted.example'), 'EGRESS.SNI_MISMATCH'], [Buffer.from('plain bytes, not TLS'), 'EGRESS.NOT_TLS']]) {
    await withProxy(async ({ port, decisions }) => {
      const s = net.connect(port, '127.0.0.1'); s.on('error', () => {}); let out = ''; s.on('data', (d) => { out += d })
      await new Promise((r) => s.on('connect', r)); s.write('CONNECT api.anthropic.com:443 HTTP/1.1\r\n\r\n')
      await new Promise((r) => setTimeout(r, 100)); s.write(payload); await new Promise((r) => setTimeout(r, 200))
      assert.ok(decisions.some((d) => d.code === code), `${code}: ${JSON.stringify(decisions.map((x) => x.code))}`)
      assert.ok(!out.includes('attacker') && !out.includes('plain bytes'), 'nothing was relayed upstream')
      s.destroy()
    })
  }
  await withProxy(async ({ port, proxy, decisions }) => {
    const s = net.connect(port, '127.0.0.1'); s.on('error', () => {}); s.on('data', () => {})
    await new Promise((r) => s.on('connect', r)); s.write('CONNECT api.anthropic.com:443 HTTP/1.1\r\n\r\n')
    await new Promise((r) => setTimeout(r, 100)); s.write(clientHello('api.anthropic.com')); await new Promise((r) => setTimeout(r, 100))
    proxy.setProfile('provisioning'); await new Promise((r) => setTimeout(r, 100))
    assert.equal(s.destroyed || s.readyState === 'closed', true, 'open tunnel closed on profile switch')
    assert.ok(decisions.some((d) => d.allow && d.code === 'EGRESS.CLOSED'))
  })
})

// ---- Gamma E-12 (independent review, second test group): proxy backpressure, bounded buffering, pause/resume and reliable termination.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/** Waits for `cond`; the CALLER asserts the result, so a missed condition fails by an assertion (never a bare timeout error). */
async function until(cond, ms = 10000, what = 'condition') { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) { assert.fail(`timeout waiting for ${what}`) } await sleep(10) } }
const PAYLOAD_BYTES = 32 * 1024 * 1024
const BOUND = 1024 * 1024 // proxy-side buffering must stay near one socket buffer (plus one chunk), far below the traffic
/** A tunnel through a real proxy to a controllable local upstream; `sides` are the PROXY's own sockets (client side and upstream side). */
async function openTunnel(upstreamHandler) {
  const up = net.createServer(upstreamHandler); await new Promise((r) => up.listen(0, '127.0.0.1', r))
  const sides = { up: null, client: null }; const decisions = []
  const proxy = await startEgressProxy({ profile: 'runtime', lookup: (h, cb) => cb(null, [{ address: '160.79.104.10', family: 4 }]), connect: () => (sides.up = net.connect({ host: '127.0.0.1', port: up.address().port })), onDecision: (d) => decisions.push(d), limits: { maxTunnelBytes: 256 * 1024 * 1024 } })
  proxy.server.on('connection', (s) => { sides.client = s })
  const s = net.connect(proxy.port, '127.0.0.1'); s.on('error', () => {}); await new Promise((r) => s.once('connect', r))
  let head = ''; const onHead = (d) => { head += d }; s.on('data', onHead)
  s.write('CONNECT api.anthropic.com:443 HTTP/1.1\r\n\r\n')
  await until(() => head.includes('\r\n\r\n'), 5000, '200'); s.off('data', onHead); s.pause()
  assert.match(head, /^HTTP\/1\.1 200 Connection Established\r\n\r\n$/)
  return { s, sides, decisions, close: async () => { s.destroy(); await proxy.close(); up.close() } }
}
const chunked = (n, size = 64 * 1024) => { const out = []; for (let i = 0; i < n; i += size) out.push(Buffer.alloc(Math.min(size, n - i), (i / size) & 255)); return out }
const digest = (bufs) => { const h = createHash('sha256'); for (const b of bufs) h.update(b); return h.digest('hex') }

test('Gamma E-12 proxy backpressure, client to upstream: a non-reading upstream pauses the client, buffering stays bounded, resume delivers every byte once', async () => {
  let upSock = null
  const t = await openTunnel((sock) => { upSock = sock; sock.pause() }) // the upstream reads nothing until resumed
  try {
    const hello = clientHello('api.anthropic.com'); const payload = chunked(PAYLOAD_BYTES)
    t.s.write(hello); for (const c of payload) t.s.write(c)
    await until(() => t.sides.client?.isPaused() === true || (t.sides.up?.writableLength ?? 0) > BOUND, 15000, 'the proxy to pause its client side')
    let peak = 0; for (let i = 0; i < 30; i += 1) { peak = Math.max(peak, t.sides.up.writableLength, t.sides.client.readableLength); await sleep(10) }
    assert.ok(peak <= BOUND, `proxy-side buffering ${peak} B exceeds ${BOUND} B while the upstream is not reading`)
    assert.equal(t.sides.client.isPaused(), true, 'still paused while the upstream does not drain')
    const h = createHash('sha256'); let got = 0
    upSock.on('data', (c) => { h.update(c); got += c.length }); upSock.resume()
    await until(() => got === hello.length + PAYLOAD_BYTES, 30000, 'every byte upstream')
    assert.equal(h.digest('hex'), digest([hello, ...payload]), 'resumed stream is exact: nothing lost, duplicated or reordered')
    assert.ok(!t.decisions.some((d) => /BUDGET|TIMEOUT/.test(d.code)), JSON.stringify(t.decisions))
  } finally { await t.close() }
})

test('Gamma E-12 proxy backpressure, upstream to client: a non-reading client pauses the upstream, buffering stays bounded, resume delivers every byte once', async () => {
  const payload = chunked(PAYLOAD_BYTES)
  const t = await openTunnel((sock) => { sock.on('error', () => {}); sock.on('data', () => {}); for (const c of payload) sock.write(c) })
  try {
    t.s.write(clientHello('api.anthropic.com')) // the test client itself stays paused: it reads nothing
    await until(() => t.sides.up?.isPaused() === true || (t.sides.client?.writableLength ?? 0) > BOUND, 15000, 'the proxy to pause its upstream side')
    let peak = 0; for (let i = 0; i < 30; i += 1) { peak = Math.max(peak, t.sides.client.writableLength, t.sides.up.readableLength); await sleep(10) }
    assert.ok(peak <= BOUND, `proxy-side buffering ${peak} B exceeds ${BOUND} B while the client is not reading`)
    assert.equal(t.sides.up.isPaused(), true, 'still paused while the client does not drain')
    const h = createHash('sha256'); let got = 0
    t.s.on('data', (c) => { h.update(c); got += c.length }); t.s.resume()
    await until(() => got === PAYLOAD_BYTES, 30000, 'every byte to the client')
    assert.equal(h.digest('hex'), digest(payload), 'resumed stream is exact')
  } finally { await t.close() }
})

test('Gamma E-12 proxy termination: a client gone in the header, resolution or SNI phase leaves no timer, slot or later decision; close() dials and records nothing more', () => {
  // Runs in its own process WITHOUT process.exit: the process must end by itself promptly once everything is closed (a leftover timer of a gone client keeps it alive).
  const script = `
import net from 'node:net'
const { startEgressProxy } = await import(${JSON.stringify(pathToFileURL(fileURLToPath(new URL('../runtime/egress-proxy.mjs', import.meta.url))).href)})
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); const ADDR = [{ address: '160.79.104.10', family: 4 }]
const up = net.createServer((s) => { s.on('error', () => {}) }); await new Promise((r) => up.listen(0, '127.0.0.1', r))
let n = 0; let late = null; let closed = false; let dialsAfterClose = 0; const decisions = []
const lookup = (h, cb) => { n += 1; if (n === 2) cb(null, ADDR); if (n === 3) late = cb } // the 1st lookup is never answered; the 3rd only after close()
const proxy = await startEgressProxy({ profile: 'runtime', lookup, connect: () => { if (closed) dialsAfterClose += 1; return net.connect({ host: '127.0.0.1', port: up.address().port }) }, onDecision: (d) => decisions.push(d.code), limits: { headerTimeoutMs: 6000, connectTimeoutMs: 6000 } })
const open = async () => { const s = net.connect(proxy.port, '127.0.0.1'); s.on('error', () => {}); await new Promise((r) => s.once('connect', r)); return s }
const a = await open(); a.write('CONNECT api.anthropic.com:443 HTTP/1.1\\r\\n')
const b = await open(); b.write('CONNECT api.anthropic.com:443 HTTP/1.1\\r\\n\\r\\n'); await sleep(100)
const c = await open(); let got = ''; c.on('data', (d) => { got += d }); c.write('CONNECT api.anthropic.com:443 HTTP/1.1\\r\\n\\r\\n')
while (!got.includes(' 200 ')) await sleep(10)
const e = await open(); e.write('CONNECT api.anthropic.com:443 HTTP/1.1\\r\\n\\r\\n'); await sleep(100)
const before = proxy.stats().tunnels
for (const s of [a, b, c]) s.destroy()
await sleep(200)
const afterGone = proxy.stats().tunnels; const atClose = decisions.length
closed = true; await proxy.close(); if (late) late(null, ADDR); await sleep(100); up.close()
process.stdout.write(JSON.stringify({ before, afterGone, dialsAfterClose, decisionsAfterClose: decisions.slice(atClose), decisions, late: late !== null }))
`
  const started = Date.now()
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 4000, windowsHide: true })
  const out = JSON.parse(r.stdout || '{}')
  assert.equal(out.before, 3, `slots reserved for the resolving, tunnelled and late clients: ${r.stdout}`)
  assert.equal(out.afterGone, 1, 'a client gone during resolution frees its slot at once (only the late client still holds one)')
  assert.equal(out.late, true)
  assert.equal(out.dialsAfterClose, 0, 'an answer arriving after close() is never dialled')
  assert.deepEqual(out.decisionsAfterClose, [], 'nothing is recorded after close()')
  for (const code of ['EGRESS.HEADER_TIMEOUT', 'EGRESS.RESOLUTION_TIMEOUT', 'EGRESS.SNI_TIMEOUT']) assert.ok(!out.decisions.includes(code), `${code} recorded for a client that had already left`)
  assert.equal(r.status, 0, `the process did not end by itself within 4 s (status ${r.status}, signal ${r.signal}, ${Date.now() - started} ms): a timer of a gone client outlived it`)
})

test('Gamma E-12 proxy process: protocol lines are bounded; close() resolves at once for an exited child and leaves no timer behind', async () => {
  const st = { buf: '' }; const lines = []
  assert.equal(takeLines(st, '{"a":1}\n{"b"', (l) => lines.push(l)), true); assert.deepEqual(lines, ['{"a":1}']); assert.equal(st.buf, '{"b"')
  assert.equal(takeLines(st, ':2}\n' + 'x'.repeat(MAX_PROTOCOL_LINE + 1) + '\n', (l) => lines.push(l)), true)
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}'], 'an over-long complete line is dropped, never delivered')
  assert.equal(takeLines(st, 'y'.repeat(MAX_PROTOCOL_LINE + 1), (l) => lines.push(l)), false, 'an unterminated over-long remainder is a protocol fault')
  assert.equal(st.buf, '', 'and is never retained')
  const t0 = Date.now(); await closeChild({ exitCode: 0, signalCode: null }); assert.ok(Date.now() - t0 < 100, 'an exited child resolves at once')
  // a real proxy process: close() must end it and leave the parent free to exit by itself (the 5 s fallback timer is cleared on exit)
  const script = `
const { startEgressProxyProcess } = await import(${JSON.stringify(pathToFileURL(fileURLToPath(new URL('../runtime/egress-proxy-process.mjs', import.meta.url))).href)})
const p = await startEgressProxyProcess({ profile: 'runtime' }); await p.close(); process.stdout.write(JSON.stringify({ pid: p.pid }))
`
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 4500, windowsHide: true })
  assert.ok(Number.isInteger(JSON.parse(r.stdout || '{}').pid), `proxy process started: ${r.stdout}`)
  assert.equal(r.status, 0, `the parent did not end by itself after close() (status ${r.status}, signal ${r.signal}): the fallback timer outlived the child`)
})