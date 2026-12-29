// Gamma E-4 / E-5 test support — a STUB of the native pipe helper (native/dh3-pipe-helper.cs) with a SIMULATED KERNEL, run through this Node executable (the driver's test-only launcher): the server SID a client
// "measures" is the provisioned SID of the endpoint's account handle (`<handle>`, its issuer endpoint `<handle>-issuer` and, Gamma E-13, its acceptance surface `<handle>-acceptance` are served by that one
// account), and the client SID a server "measures" is the controller's (every test client is the controller) unless `clientSid` says otherwise. Behaviour
// is fixed in the script's bytes, so the policy pin binds it. It never stands for a real helper or a real account; the kernel measurement itself is the owner's C-5 acceptance.
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/** @param {string} dir  @param {{sids:Record<string,string>, controllerSid:string, clientSid?:string}} o  sids: account handle -> SID */
export function kernelPipeStub(dir, { sids, controllerSid, clientSid = null }) {
  const src = `'use strict'
const SIDS = ${JSON.stringify(sids)}; const CONTROLLER = ${JSON.stringify(controllerSid)}; const CLIENT = ${JSON.stringify(clientSid)}
const net = require('net'); const fs = require('fs')
const self = require('crypto').createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex')
const a = process.argv.slice(2); const line = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const handleOf = (ep) => { const m = /patelrep-dh3-([a-z0-9._-]+?)(\\.sock)?$/.exec(ep.split(/[\\\\/]/).pop()) || /^([a-z0-9._-]+?)\\.sock$/.exec(ep.split(/[\\\\/]/).pop()); const h = m ? m[1] : ''; return h.replace(/-(issuer|acceptance)$/, '') }
if (a[0] === 'connect') {
  const ep = a[2]; const expect = a[4]; let relaying = false
  const sock = net.connect(ep); sock.on('error', () => { if (relaying) process.exit(0); line({ error: 'PIPE.UNREACHABLE' }); process.exit(2) })
  sock.on('connect', () => {
    const measured = SIDS[handleOf(ep)] || 'S-1-5-21-0-0-0-0'
    if (measured !== expect) { line({ error: 'PIPE.SERVER_NOT_EXPECTED_ACCOUNT' }); process.exit(2) }
    sock.write(Buffer.from([1])); line({ event: 'connected', helper_sha256: self, server_pid: process.pid, server_proof: 'pipe-owner-and-access-list', server_sid: measured }); relaying = true
    process.stdin.on('data', (d) => sock.write(d)); sock.on('data', (d) => process.stdout.write(d)); sock.on('close', () => process.exit(0))
  })
} else {
  const ep = a[2]; const allow = a[4]
  const frame = (t, id, p) => { const h = Buffer.alloc(9); h.write(t, 0, 'latin1'); h.writeUInt32BE(id, 1); h.writeUInt32BE(p.length, 5); process.stdout.write(Buffer.concat([h, p])) }
  const J = (o) => Buffer.from(JSON.stringify(o))
  if (process.platform !== 'win32') { try { fs.unlinkSync(ep) } catch (e) {} }
  const conns = new Map(); let next = 1
  const srv = net.createServer((sock) => {
    const id = next++; sock.on('error', () => {})
    sock.once('data', (d) => {
      const measured = CLIENT || CONTROLLER
      if (d[0] !== 1) { frame('A', id, J({ refused: 'PIPE.CLIENT_NO_HELLO' })); return sock.destroy() }
      if (measured !== allow) { frame('A', id, J({ refused: 'PIPE.CLIENT_NOT_ALLOWED' })); return sock.destroy() }
      conns.set(id, sock); frame('O', id, J({ client_sid: measured, client_pid: 999 })); if (d.length > 1) frame('D', id, d.subarray(1))
      sock.on('data', (x) => frame('D', id, x)); sock.on('close', () => { if (conns.delete(id)) frame('C', id, Buffer.alloc(0)) })
    })
  })
  srv.on('error', () => { frame('X', 0, J({ error: 'PIPE.NAME_SQUATTED_OR_INVALID' })); process.exit(2) })
  srv.listen(ep, () => frame('L', 0, J({ event: 'listening', helper_sha256: self, pipe: ep, self_sid: SIDS[handleOf(ep)] || 'S-1-5-21-0-0-0-0' })))
  let buf = Buffer.alloc(0)
  process.stdin.on('data', (d) => { buf = Buffer.concat([buf, d]); while (buf.length >= 9) { const t = String.fromCharCode(buf[0]); const id = buf.readUInt32BE(1); const n = buf.readUInt32BE(5); if (buf.length < 9 + n) break; const p = buf.subarray(9, 9 + n); buf = buf.subarray(9 + n); const s = conns.get(id); if (!s) continue; if (t === 'D') s.write(p); else if (t === 'E') s.end(); else if (t === 'K') { conns.delete(id); s.destroy() } } })
  process.stdin.on('end', () => process.exit(3))
}
`
  const f = path.join(dir, `kernel-pipe-${randomBytes(4).toString('hex')}.cjs`); writeFileSync(f, src)
  return { path: f, sha256: createHash('sha256').update(readFileSync(f)).digest('hex') }
}
