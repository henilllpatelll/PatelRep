// D3.3 infrastructure generators: QEMU isolation invariants, guest configuration, setup verification helpers, removal containment.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { buildQemuArgs, quoteWindowsArg, validateQemuArgs } from '../runtime/qemu-args.mjs'
import { buildProvisionScript, buildUserData, SANITIZER_PY, SSH_REQUIRES_SANITIZER, SSHD_CONFIG } from '../infra/cloud-init.mjs'
import { createLoginRelay, loginOutputProblems, sanitizeTerminal } from '../runtime/login-relay.mjs'
import { checkBundleBytes, importBundle } from '../runtime/artifact-transfer.mjs'
import { resolveGit } from '../authority/trusted-git.mjs'
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fetchVerified, loadArtifacts, packageInstallSteps, parseDigest, parseGpgStatus, pinnedPackageFiles, pinnedPackagesInstalled, plan, qemuBinaryPins, rollback, verifyQemuBinaries } from '../infra/setup.mjs'
import { assertQemuBinary, createOverlay, qemuImg, startVm } from '../runtime/vm-controller.mjs'
import { isInside, layout } from '../infra/layout.mjs'
import { atomicWriteJson } from '../lib/atomic.mjs'
import { MANAGED_SETTINGS } from '../runtime/launcher.mjs'

const Q = { name: 'dh3-w1', ramMb: 1024, cpus: 2, accel: 'tcg', taskDisk: 'C:\\x\\task.qcow2', authDisk: 'C:\\x\\auth.qcow2', seedIso: null, sshPort: 40022 }

test('QEMU argv: no default devices, no host channels, restricted user net with one loopback SSH forward, no shared folders', () => {
  const a = buildQemuArgs(Q)
  assert.deepEqual(validateQemuArgs(a), [])
  const s = a.join(' ')
  assert.match(s, /-netdev user,id=n0,restrict=on,ipv6=off,hostname=dh3-w1,hostfwd=tcp:127\.0\.0\.1:40022-:22/)
  for (const bad of ['guestfwd', 'smb=', '-virtfs', 'fat:', 'spice', 'vnc', 'usb-', 'virtio-serial', '9p', 'server=on']) assert.ok(!s.includes(bad), bad)
  assert.ok(s.includes('-serial none') && s.includes('-monitor none') && s.includes('-display none') && s.includes('-parallel none'))
  assert.ok(s.includes('-accel tcg,thread=multi') && !s.includes('accel=tcg'), 'QEMU 11 rejects -machine accel= together with -accel')
  assert.ok(buildQemuArgs({ ...Q, accel: 'whpx' }).includes('whpx'))
  for (const bad of [{ ramMb: 100 }, { ramMb: 1000 }, { cpus: 9 }, { accel: 'kvm' }, { name: 'x' }, { sshPort: 22 }, { taskDisk: 'a,file=fat:C:\\' }]) assert.throws(() => buildQemuArgs({ ...Q, ...bad }))
})

test('QEMU validator is an exact allow-list: smuggled flags, devices, NICs, drives and channels are refused (unauthorized host resource access)', () => {
  const a = buildQemuArgs(Q)
  assert.ok(!a.some((x) => /qmp|^-chardev$|^-mon$|^-qmp$/.test(x)), 'there is no QMP/monitor channel at all')
  const sw = (i, v) => { const b = [...a]; b[b.indexOf(i) + 1] = v; return validateQemuArgs(b) }
  for (const v of ['user,id=n0,ipv6=off,hostname=dh3-w1,hostfwd=tcp:127.0.0.1:1-:22', 'user,id=n0,restrict=on,ipv6=off,hostname=dh3-w1,hostfwd=tcp:0.0.0.0:40022-:22',
    'user,id=n0,restrict=on,ipv6=off,hostname=dh3-w1,hostfwd=tcp:127.0.0.1:40022-:22,guestfwd=tcp:10.0.2.100:80-tcp:127.0.0.1:8000', 'user,id=n0,restrict=on,ipv6=off,hostname=dh3-w1,hostfwd=tcp:127.0.0.1:40022-:22,smb=C:\\', 'tap,id=n0', 'user,id=n0,restrict=on,hostname=dh3-w1,hostfwd=tcp:127.0.0.1:40022-:22'])
    assert.ok(sw('-netdev', v).includes('FORBIDDEN_VALUE:-netdev'), v)
  assert.ok(sw('-serial', 'tcp:127.0.0.1:9').includes('FORBIDDEN_VALUE:-serial'))
  assert.ok(sw('-display', 'sdl').includes('FORBIDDEN_VALUE:-display'))
  for (const extra of [['-qmp', 'tcp:127.0.0.1:1,server=on,wait=off'], ['-chardev', 'pipe,id=x,path=y'], ['-mon', 'chardev=x,mode=control']]) assert.ok(validateQemuArgs([...a, ...extra]).some((p) => p.startsWith('FORBIDDEN_FLAG')), extra[0])
  for (const extra of [['-virtfs', 'local,path=C:\\'], ['-nic', 'user'], ['-net', 'user'], ['-object', 'memory-backend-file,id=m,mem-path=C:\\x'], ['-blockdev', 'driver=vvfat,dir=C:\\'], ['-readconfig', 'x.cfg'], ['-fw_cfg', 'name=opt/x,file=C:\\x'], ['-add-fd', 'fd=3,set=1'], ['-mem-path', 'C:\\'], ['-bios', 'x.bin'], ['-kernel', 'x'], ['-incoming', 'exec:calc'], ['-plugin', 'x.dll'], ['-gdb', 'tcp::1'], ['-S']])
    assert.ok(validateQemuArgs([...a, ...extra]).some((p) => p.startsWith('FORBIDDEN_FLAG')), extra[0])
  for (const dev of ['virtio-serial-pci', 'usb-host,vendorid=1', 'virtio-9p-pci,fsdev=x', 'ivshmem-plain', 'vhost-vsock-pci,guest-cid=3', 'virtio-net-pci,netdev=n1'])
    assert.ok(validateQemuArgs([...a, '-device', dev]).includes('FORBIDDEN_VALUE:-device'), dev)
  for (const drv of ['file=fat:rw:C:\\Users', 'file=C:\\x\\task.qcow2,if=none,id=task,format=raw', 'driver=vvfat,dir=C:\\,id=task']) assert.ok(validateQemuArgs([...a, '-drive', drv]).includes('FORBIDDEN_VALUE:-drive'), drv)
  assert.ok(validateQemuArgs([...a, '-netdev', a[a.indexOf('-netdev') + 1].replace('n0', 'n1')]).includes('NETDEV_COUNT'))
  assert.ok(validateQemuArgs(a.filter((x) => x !== '-nodefaults')).includes('NODEFAULTS_MISSING'))
})
test('Windows argument quoting follows CommandLineToArgvW rules', () => {
  assert.equal(quoteWindowsArg('plain'), 'plain'); assert.equal(quoteWindowsArg(''), '""')
  assert.equal(quoteWindowsArg('a b'), '"a b"'); assert.equal(quoteWindowsArg('a"b'), '"a\\"b"'); assert.equal(quoteWindowsArg('C:\\a b\\'), '"C:\\a b\\\\"')
})

const KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAASYNTHETIC\n-----END OPENSSH PRIVATE KEY-----\n'
test('guest config: ctl-only SSH, no forwarding except one remote listen, root-owned managed settings, worker without sudo or SSH', () => {
  const ud = buildUserData({ name: 'dh3-w1', controllerPublicKey: 'ssh-ed25519 AAAAC3Nza dh3-controller', hostKeyPrivate: KEY, hostKeyPublic: 'ssh-ed25519 AAAAhost dh3-guest-host' })
  assert.match(ud, /^#cloud-config\n/)
  for (const l of ['AllowUsers ctl', 'AllowAgentForwarding no', 'X11Forwarding no', 'PermitTunnel no', 'AllowStreamLocalForwarding no', 'AllowTcpForwarding remote', 'PermitListen 127.0.0.1:3128', 'PermitOpen none', 'PasswordAuthentication no']) assert.ok(SSHD_CONFIG.includes(l), l)
  const worker = ud.slice(ud.indexOf('- name: worker'), ud.indexOf('write_files:'))
  assert.ok(!/sudo|ssh_authorized_keys/.test(worker), 'worker has no sudo and no SSH key')
  assert.ok(ud.includes(`"disableAllHooks": true`) && ud.includes('/etc/claude-code/managed-settings.json'))
  assert.equal(MANAGED_SETTINGS.allowManagedHooksOnly, true); assert.equal(MANAGED_SETTINGS.allowManagedMcpServersOnly, true)
  assert.ok(!/ANTHROPIC|TOKEN|GITHUB|SUPABASE|RAILWAY|VERCEL|EXPO|TELEGRAM/.test(ud.replace(/OPENSSH PRIVATE KEY/g, '')), 'no host credential of any kind is placed in the guest')
  assert.throws(() => buildUserData({ name: 'x', controllerPublicKey: 'ssh-rsa AAA', hostKeyPrivate: KEY, hostKeyPublic: 'ssh-ed25519 AAA' }), /BAD_KEY/)
})

test('provision script verifies the pinned digest in the guest, installs root-owned read-only, disables cloud-init, removes the apt proxy', () => {
  const s = buildProvisionScript({ claudeSha512Hex: 'a'.repeat(128), claudeVersion: '2.1.331' })
  assert.ok(s.includes(`${'a'.repeat(128)}  /tmp/dh3-claude.tgz" | sha512sum -c -`))
  assert.ok(s.includes('install -o root -g root -m 0555') && s.includes('touch /etc/cloud/cloud-init.disabled') && s.includes('rm -f /etc/apt/apt.conf.d/90dh3-proxy'))
  assert.ok(/^set -euo pipefail/.test(s))
  assert.throws(() => buildProvisionScript({ claudeSha512Hex: 'zz', claudeVersion: '2.1.331' }), /BAD_PIN/)
})

test('artifact pins: every artifact is HTTPS and pinned; SRI parsing; GPG status parsing needs VALIDSIG with the pinned primary key', () => {
  const A = loadArtifacts().artifacts
  for (const [k, a] of Object.entries(A)) { assert.match(a.url, /^https:\/\//, k); assert.ok(a.max_bytes > 0) }
  assert.equal(parseDigest(A.claude_linux_x64).alg, 'sha512'); assert.equal(parseDigest(A.claude_linux_x64).hex.length, 128)
  assert.equal(parseDigest(A.debian_image).hex, A.debian_image.sha512)
  assert.equal(parseDigest({}), null)
  const ok = '[GNUPG:] GOODSIG 46BD761F7A49B0EC x\n[GNUPG:] VALIDSIG AAAA 2026-01-01 0 4 0 1 10 00 0EBF782C5D53F7E5FB02A66746BD761F7A49B0EC\n'
  assert.equal(parseGpgStatus(ok).primary_fpr, A.msys2_base.gpg_fingerprint)
  assert.equal(parseGpgStatus(`${ok}[GNUPG:] BADSIG x\n`).ok, false)
  assert.equal(parseGpgStatus('[GNUPG:] NO_PUBKEY x').ok, false)
})

test('fetchVerified: digest mismatch and size cap leave no file; non-HTTPS refused', async () => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'dh3-fetch-'))
  try {
    const body = Buffer.from('payload')
    const fake = async () => ({ ok: true, status: 200, url: 'https://example.invalid/x', body: (async function* () { yield body })() })
    const good = createHash('sha256').update(body).digest('hex')
    assert.equal((await fetchVerified('https://example.invalid/x', path.join(d, 'a'), { alg: 'sha256', hex: good, maxBytes: 100, fetchImpl: fake })).fetched, true)
    await assert.rejects(fetchVerified('https://example.invalid/x', path.join(d, 'b'), { alg: 'sha256', hex: '0'.repeat(64), maxBytes: 100, fetchImpl: fake }), /DIGEST_MISMATCH/)
    assert.equal(existsSync(path.join(d, 'b')), false); assert.equal(existsSync(path.join(d, 'b.partial')), false)
    await assert.rejects(fetchVerified('https://example.invalid/x', path.join(d, 'c'), { alg: 'sha256', hex: good, maxBytes: 3, fetchImpl: fake }), /TOO_LARGE/)
    await assert.rejects(fetchVerified('http://example.invalid/x', path.join(d, 'e'), { alg: 'sha256', hex: good, maxBytes: 100, fetchImpl: fake }), /NOT_HTTPS/)
  } finally { rmSync(d, { recursive: true, force: true }) }
})

test('removal is manifest-bound and refuses anything outside the D3.3 root', () => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'dh3-rm-'))
  const outside = mkdtempSync(path.join(os.tmpdir(), 'dh3-outside-'))
  try {
    const root = path.join(d, 'root'); const L = layout(root); mkdirSync(path.join(root, 'images'), { recursive: true })
    assert.ok(isInside(root, path.join(root, 'images'))); assert.ok(!isInside(root, `${root}-evil`)); assert.ok(!isInside(root, outside))
    atomicWriteJson(L.manifest, { created: [root, path.join(root, 'images'), outside] })
    assert.equal(rollback({ root, log: () => {} }).code, 'ROLLBACK.OUTSIDE_ROOT')
    assert.ok(existsSync(outside) && existsSync(path.join(root, 'images')), 'nothing is removed when any entry is outside')
    atomicWriteJson(L.manifest, { created: [root, path.join(root, 'images')] })
    assert.equal(rollback({ root, dryRun: true, log: () => {} }).ok, true); assert.ok(existsSync(root))
    assert.equal(rollback({ root, log: () => {} }).ok, true); assert.equal(existsSync(root), false)
    assert.throws(() => L.worker('../../x'), /INVALID_WORKER_ID/)
  } finally { rmSync(d, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }) }
})

test('security S6: login relay strips terminal escapes and refuses non-login hosts or the API-key scope', () => {
  assert.equal(sanitizeTerminal('ok\u001b]52;c;ZXZpbA==\u0007 \u001b]8;;https://evil.example/\u001b\\link\u001b]8;;\u001b\\ \u001b[31mred\u001b[0m\u0007\r\n'), 'ok link red\r\n')
  assert.deepEqual(loginOutputProblems('Open https://claude.ai/oauth/authorize?scope=user:inference and https://platform.claude.com/x'), [])
  assert.ok(loginOutputProblems('Open https://evil.example/oauth').some((p) => p.startsWith('LOGIN.URL_HOST_NOT_ALLOWED')))
  assert.ok(loginOutputProblems('https://claude.ai/oauth/authorize?scope=org%3Acreate_api_key').includes('LOGIN.API_KEY_SCOPE_REQUESTED'))
  assert.ok(loginOutputProblems('http://claude.ai/x').includes('LOGIN.URL_NOT_HTTPS'))
  assert.ok(loginOutputProblems('https://user:pw@claude.ai/x').includes('LOGIN.URL_USERINFO'))
})

test('Gamma E-12 login relay: malformed URL spellings, URLs split across chunks, oversized complete lines and termination — nothing unchecked is shown, and after an abort nothing at all', () => {
  const run = (chunks, { end = true } = {}) => { const out = []; let killed = 0; let ab = null; const r = createLoginRelay({ write: (t) => out.push(t), kill: () => { killed += 1 }, onAbort: (p) => { ab = p } }); for (const c of chunks) r.push(c); if (end) r.end(); return { text: out.join(''), killed, ab } }
  for (const u of ['https:\\\\evil.example/login', 'https:/evil.example/login', 'HTTPS://evil.example/x', 'https:evil.example']) { const r = run([`Open ${u}\n`]); assert.ok(r.ab?.some((p) => p.startsWith('LOGIN.URL_HOST_NOT_ALLOWED')), u); assert.ok(!r.text.includes('evil'), `${u} never shown`); assert.equal(r.killed, 1) }
  const split = run(['Open htt', 'ps://ev', 'il.example/', 'x\nmore\n']); assert.ok(split.ab, 'a URL split across chunks is re-joined and checked'); assert.ok(!split.text.includes('evil') && !split.text.includes('ev'), split.text)
  const ok = run(['Visit https://claude.ai/oauth/authorize?scope=user:inference\n', 'Paste code here:']); assert.equal(ok.ab, null); assert.match(ok.text, /claude\.ai/); assert.match(ok.text, /Paste code here:$/, 'a prompt without a newline is shown')
  const long = run([`https://evil.example/${'a'.repeat(9000)}\n`]); assert.deepEqual(long.ab, ['LOGIN.LINE_TOO_LONG'], 'an oversized COMPLETE line is refused, never cut to a window that hides its URL'); assert.equal(long.text, '')
  const hidden = run([`${'x'.repeat(8100)} https://evil.example/x ${'y'.repeat(100)}\n`]); assert.ok(hidden.ab, 'a URL inside a long line is still checked'); assert.equal(hidden.text, '')
  const after = run(['https://evil.example/\n', 'harmless\n']); assert.ok(after.ab); assert.equal(after.text, '', 'nothing more after an abort'); assert.equal(after.killed, 1)
  const tail = run(['done; see https://evil.example/x'], { end: true }); assert.ok(tail.ab, 'the remaining fragment at the end of the session is checked too'); assert.equal(tail.text, '')
  const relayErr = createLoginRelay({ write: () => { throw new Error('tty gone') }, kill: () => {}, onAbort: () => {} }); relayErr.push('plain line\n'); assert.deepEqual(relayErr.aborted(), ['LOGIN.RELAY_ERROR'], 'a relay error aborts (ssh is killed)')
})

test('security S2: bundle import refuses gitdir redirects and bad headers, and recomputes the tree with host git', () => {
  assert.equal(checkBundleBytes(Buffer.from('gitdir: C:/Users/x/PatelRep/.git\n')), 'BUNDLE.BAD_HEADER')
  assert.equal(checkBundleBytes(Buffer.alloc(0)), 'BUNDLE.EMPTY')
  assert.equal(importBundle(Buffer.from('gitdir: ../../.git\n')).code, 'BUNDLE.BAD_HEADER')
  const d = mkdtempSync(path.join(os.tmpdir(), 'dh3-git-'))
  try {
    // D3.6 Linux compatibility: the fixture's git is the platform's trusted absolute git (it was hard-coded to the Windows path, so this test could not run elsewhere)
    const tg = resolveGit(); assert.ok(tg.ok, tg.code)
    const env = { ...(process.env.SYSTEMROOT ? { SYSTEMROOT: process.env.SYSTEMROOT } : {}), PATH: [path.dirname(tg.exe), ...(process.platform === 'win32' ? [`${process.env.SYSTEMROOT}\\System32`] : [])].join(path.delimiter), HOME: d, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(d, 'none') }
    const g = (...a) => spawnSync(tg.exe, a, { cwd: path.join(d, 'w'), env, encoding: 'utf8' })
    mkdirSync(path.join(d, 'w')); g('init', '-q'); writeFileSync(path.join(d, 'w', 'a.txt'), 'hello\n'); g('add', 'a.txt'); g('-c', 'user.email=t@x', '-c', 'user.name=t', 'commit', '-q', '-m', 'a')
    const tree = g('rev-parse', 'HEAD^{tree}').stdout.trim(); g('bundle', 'create', '-q', path.join(d, 'b.bundle'), 'HEAD')
    const r = importBundle(readFileSync(path.join(d, 'b.bundle')))
    assert.equal(r.ok, true, r.code); assert.equal(r.tree, tree)
    const corrupt = readFileSync(path.join(d, 'b.bundle')); corrupt[corrupt.length - 30] ^= 0xff
    assert.equal(importBundle(corrupt).ok, false, 'a corrupted pack is refused')
    for (const git of [null, 'git', 'relative/git']) assert.equal(importBundle(readFileSync(path.join(d, 'b.bundle')), { git }).code, 'BUNDLE.NO_TRUSTED_GIT', `no trusted absolute git (${git}) = a refusal, never a bare git`)
  } finally { rmSync(d, { recursive: true, force: true }) }
})

test('security B1/S4: guest hardening — fd-relative O_NOFOLLOW sanitizer that wipes on failure, sshd requires it, ptrace restricted, bypass disabled by managed settings', () => {
  for (const s of ['O_NOFOLLOW', 'O_EXCL', 'dir_fd=', 'st_nlink != 1', 'O_NONBLOCK', 'sys.exit(1)', 'CRED_KEYS', '/run/dh3-sanitized']) assert.ok(SANITIZER_PY.includes(s), s)
  assert.ok(!/open\(tmp, "w"\)/.test(SANITIZER_PY), 'no path-based write that could follow a planted symlink')
  assert.match(SSH_REQUIRES_SANITIZER, /Requires=patelrep-sanitize-home\.service/)
  const ud = buildUserData({ name: 'dh3-w1', controllerPublicKey: 'ssh-ed25519 AAAAC3Nza dh3-controller', hostKeyPrivate: KEY, hostKeyPublic: 'ssh-ed25519 AAAAhost dh3-guest-host' })
  assert.ok(ud.includes('/etc/systemd/system/ssh.service.d/10-dh3-requires-sanitizer.conf') && ud.includes('/etc/systemd/system/ssh.socket.d/10-dh3-requires-sanitizer.conf'))
  assert.ok(ud.includes('kernel.yama.ptrace_scope = 2'))
  assert.ok(ud.includes('"disableBypassPermissionsMode": "disable"'))
  assert.ok(buildProvisionScript({ claudeSha512Hex: 'a'.repeat(128), claudeVersion: '2.1.331' }).includes('/etc/apt/mirrors/*.list'), 'Debian 13 mirror lists are rewritten to HTTPS')
})

test('QEMU comes from exact, sha256-pinned package files at the pinned version, never the repository latest', () => {
  const art = loadArtifacts()
  const pkgs = pinnedPackageFiles(art)
  assert.deepEqual(pkgs.map((p) => p.name).sort(), ['mingw-w64-ucrt-x86_64-ncurses', 'mingw-w64-ucrt-x86_64-qemu', 'mingw-w64-ucrt-x86_64-qemu-common', 'mingw-w64-ucrt-x86_64-qemu-guest-agent', 'mingw-w64-ucrt-x86_64-qemu-image-util'])
  for (const p of pkgs) assert.equal(p.url, `https://repo.msys2.org/mingw/ucrt64/${p.name}-${p.version}-any.pkg.tar.zst`)
  const qemu = pkgs.filter((p) => p.name.startsWith('mingw-w64-ucrt-x86_64-qemu'))
  for (const p of qemu) assert.ok(p.version.startsWith(`${art.qemu_version}-`), `${p.name} is pinned at the QEMU version the setup check requires`)
  assert.equal(new Set(qemu.map((p) => p.version)).size, 1, 'the QEMU split packages share one version')
  // qemu-system-x86_64.exe imports libncursesw6.dll but the qemu package does not declare ncurses (2026-12-19, fresh dh3-worker install)
  assert.equal(pkgs.find((p) => p.name === 'mingw-w64-ucrt-x86_64-ncurses')?.version, '6.6-5', 'ncurses, an undeclared runtime DLL of QEMU, is pinned too')
  assert.match(plan(layout('C:\\R\\PatelRep\\dh3'), art)[2], /mingw-w64-ucrt-x86_64-ncurses 6\.6-5/)
  assert.equal(Object.hasOwn(art, 'msys2_packages'), false, 'no unpinned package name list remains')
  const bad = (edit) => { const a = structuredClone(art); edit(a.msys2_package_files[0]); return () => pinnedPackageFiles(a) }
  assert.throws(bad((f) => { f.url = f.url.replace('https:', 'http:') }), /SETUP\.BAD_PACKAGE_PIN/)
  assert.throws(bad((f) => { f.url = f.url.replace('11.1.3-2', '11.2.0-1') }), /SETUP\.BAD_PACKAGE_PIN/, 'the URL must name exactly the pinned version')
  assert.throws(bad((f) => { f.sha256 = 'f'.repeat(63) }), /SETUP\.BAD_PACKAGE_PIN/)
  assert.throws(bad((f) => { delete f.sig_sha256 }), /SETUP\.BAD_PACKAGE_PIN/)
  assert.throws(bad((f) => { f.name = "x'; rm -rf /" }), /SETUP\.BAD_PACKAGE_PIN/)
  assert.throws(() => pinnedPackageFiles({ ...art, msys2_package_files: [] }), /SETUP\.NO_PACKAGE_PINS/)
  assert.match(plan(layout('C:\\R\\PatelRep\\dh3'), art)[2], /PINNED package files .*mingw-w64-ucrt-x86_64-qemu 11\.1\.3-2/)
})

test('the pinned version is detected from pacman\'s local database only, and the install steps quote every path', () => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'd33-pkg-'))
  try {
    const L = layout(path.join(d, 'PatelRep', 'dh3'))
    const pkgs = pinnedPackageFiles(loadArtifacts())
    const db = path.join(L.msys2, 'var', 'lib', 'pacman', 'local')
    const put = (dir) => { mkdirSync(path.join(db, dir), { recursive: true }); writeFileSync(path.join(db, dir, 'desc'), '%NAME%\n') }
    assert.equal(pinnedPackagesInstalled(L, pkgs), false)
    put('mingw-w64-ucrt-x86_64-qemu-11.2.0-1'); for (const p of pkgs.slice(1)) put(`${p.name}-${p.version}`)
    assert.equal(pinnedPackagesInstalled(L, pkgs), false, 'a drifted QEMU (the 2026-12-18 11.2.0-1 case) is not the pinned install')
    put(`${pkgs[0].name}-${pkgs[0].version}`)
    assert.equal(pinnedPackagesInstalled(L, pkgs), true)
    const steps = packageInstallSteps(L, pkgs)
    assert.deepEqual(steps.slice(0, 3), ['true', 'pacman-key --init && pacman-key --populate msys2', 'pacman -Sy --noconfirm'])
    assert.ok(!steps.some((s) => / -S[a-z]* .*mingw-w64/.test(s)), 'no package is installed by name from the repository')
    for (const p of pkgs) assert.ok(steps[3].includes(`'${path.join(L.downloads, p.file).replace(/\\/g, '/')}'`), p.file)
    assert.match(steps[3], /^pacman -U --noconfirm --needed '/)
    assert.throws(() => packageInstallSteps(layout(path.join(d, "it's", 'PatelRep', 'dh3')), pkgs), /SETUP\.UNSAFE_PACKAGE_PATH/)
  } finally { rmSync(d, { recursive: true, force: true }) }
})
test('QEMU binary pin: artifacts.json pins qemu-system-x86_64.exe and qemu-img.exe; verifyQemuBinaries accepts the exact bytes and refuses a changed, missing, unpinned or malformed pin', () => {
  const art = loadArtifacts()
  const pins = qemuBinaryPins(art)
  assert.deepEqual(pins.map((p) => p.file), ['qemu-system-x86_64.exe', 'qemu-img.exe'])
  assert.deepEqual(pins.map((p) => [p.sha256, p.bytes]), [['d0343ee35fc78d25c1207780acfc15fe12d893134347ddc36082cd1aaa605f9d', 25651948], ['fcd97ab14862887d3a0718f8b8ef18f2c63107d7f1e290f5849356ede319b5b2', 1967026]])
  // each executable is traced to the sha256-pinned package file it was extracted from
  for (const [file, pkg] of [['qemu-system-x86_64.exe', 'mingw-w64-ucrt-x86_64-qemu'], ['qemu-img.exe', 'mingw-w64-ucrt-x86_64-qemu-image-util']]) {
    const b = art.qemu_binaries[file]; const f = art.msys2_package_files.find((x) => x.name === pkg)
    assert.equal(b.package, pkg); assert.equal(b.package_version, f.version); assert.equal(b.package_sha256, f.sha256, `${file} comes from the pinned ${pkg}`)
    assert.ok(/^[0-9a-f]{64}$/.test(b.package_sha256) && b.source.includes('sha256-pinned package'))
  }
  assert.match(art.qemu_version_note, /qemu_binaries/)
  const d = mkdtempSync(path.join(os.tmpdir(), 'd33-qpin-'))
  try {
    const L = layout(path.join(d, 'PatelRep', 'dh3')); mkdirSync(path.dirname(L.qemu), { recursive: true })
    const sys = Buffer.from('fake qemu-system bytes'); const img = Buffer.from('fake qemu-img')
    const h = (b) => createHash('sha256').update(b).digest('hex')
    const fake = { ...art, qemu_binaries: { 'qemu-system-x86_64.exe': { sha256: h(sys), bytes: sys.length }, 'qemu-img.exe': { sha256: h(img), bytes: img.length } } }
    writeFileSync(L.qemu, sys); writeFileSync(L.qemuImg, img)
    const ok = verifyQemuBinaries(L, fake); assert.equal(ok.ok, true); assert.equal(ok.code, null); assert.deepEqual(ok.observed, { 'qemu-system-x86_64.exe': h(sys), 'qemu-img.exe': h(img) })
    assert.equal(verifyQemuBinaries(L, fake, { only: 'qemu-img.exe' }).ok, true)
    assert.equal(verifyQemuBinaries(L, art).code, 'QEMU_BINARY_DIGEST_MISMATCH:qemu-system-x86_64.exe', 'the real pins refuse these fake files')
    // changed bytes of the same size, then a different size
    const flipped = Buffer.from(sys); flipped[0] ^= 1; writeFileSync(L.qemu, flipped)
    assert.deepEqual([verifyQemuBinaries(L, fake).ok, verifyQemuBinaries(L, fake).code], [false, 'QEMU_BINARY_DIGEST_MISMATCH:qemu-system-x86_64.exe'])
    assert.equal(verifyQemuBinaries(L, fake, { only: 'qemu-img.exe' }).ok, true, 'only the named file is checked')
    writeFileSync(L.qemu, Buffer.concat([sys, Buffer.from('x')])); assert.equal(verifyQemuBinaries(L, fake).code, 'QEMU_BINARY_DIGEST_MISMATCH:qemu-system-x86_64.exe')
    assert.equal(verifyQemuBinaries(L, fake).observed['qemu-system-x86_64.exe'], `size:${sys.length + 1}`)
    writeFileSync(L.qemu, sys); writeFileSync(L.qemuImg, Buffer.from('fake qemu-imX')); assert.equal(verifyQemuBinaries(L, fake).code, 'QEMU_BINARY_DIGEST_MISMATCH:qemu-img.exe')
    // missing, or not a file
    rmSync(L.qemuImg); assert.equal(verifyQemuBinaries(L, fake).code, 'QEMU_BINARY_ABSENT:qemu-img.exe')
    mkdirSync(L.qemuImg); assert.equal(verifyQemuBinaries(L, fake).code, 'QEMU_BINARY_ABSENT:qemu-img.exe', 'a directory is not the binary')
    rmSync(L.qemuImg, { recursive: true }); writeFileSync(L.qemuImg, img)
    // unpinned or malformed pins are refused (and never vacuously accepted)
    const bad = (edit) => { const a = structuredClone(fake); edit(a.qemu_binaries); return a }
    for (const [name, a] of [['absent', { ...art, qemu_binaries: undefined }], ['null', { ...art, qemu_binaries: null }], ['array', { ...art, qemu_binaries: [] }], ['empty', bad((q) => { delete q['qemu-img.exe']; delete q['qemu-system-x86_64.exe'] })],
      ['one file only', bad((q) => { delete q['qemu-img.exe'] })], ['extra file', bad((q) => { q['other.exe'] = q['qemu-img.exe'] })],
      ['short sha256', bad((q) => { q['qemu-img.exe'].sha256 = h(img).slice(1) })], ['uppercase sha256', bad((q) => { q['qemu-img.exe'].sha256 = h(img).toUpperCase() })], ['no sha256', bad((q) => { delete q['qemu-img.exe'].sha256 })],
      ['zero bytes', bad((q) => { q['qemu-img.exe'].bytes = 0 })], ['fractional bytes', bad((q) => { q['qemu-img.exe'].bytes = 1.5 })], ['string bytes', bad((q) => { q['qemu-img.exe'].bytes = String(img.length) })], ['null entry', bad((q) => { q['qemu-img.exe'] = null })]]) {
      assert.throws(() => qemuBinaryPins(a), /SETUP\.NO_QEMU_BINARY_PIN/, name)
      const r = verifyQemuBinaries(L, a); assert.equal(r.ok, false, name); assert.equal(r.code, 'NO_QEMU_BINARY_PIN', name)
    }
    assert.equal(verifyQemuBinaries(L, fake, { only: 'qemu-other.exe' }).code, 'NO_QEMU_BINARY_PIN', 'an unknown file name is not a vacuous pass')
    assert.throws(() => qemuBinaryPins(undefined), /SETUP\.NO_QEMU_BINARY_PIN/)
  } finally { rmSync(d, { recursive: true, force: true }) }
})

test('startVm refuses a QEMU binary that does not match its pin before writing the command line or launching anything', async () => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'd33-startvm-'))
  try {
    const L = layout(path.join(d, 'PatelRep', 'dh3')); const W = L.worker('w1'); mkdirSync(W.dir, { recursive: true })
    const opts = { name: 'dh3-w1', ramMb: 1024, cpus: 2, accel: 'tcg' }
    const untouched = () => { assert.deepEqual(readdirSync(W.dir), [], 'nothing is written into the worker directory'); assert.equal(existsSync(path.join(W.dir, 'qemu-cmdline.txt')), false) }
    // absent, then present with other bytes (and the right file name): each is refused before anything is written or spawned (this would also fail on a host without PowerShell)
    await assert.rejects(startVm(L, W, opts), /^Error: VM\.QEMU_BINARY_ABSENT:qemu-system-x86_64\.exe$/); untouched()
    mkdirSync(path.dirname(L.qemu), { recursive: true }); writeFileSync(L.qemu, 'MZ not the pinned qemu')
    await assert.rejects(startVm(L, W, opts), /^Error: VM\.QEMU_BINARY_DIGEST_MISMATCH:qemu-system-x86_64\.exe$/); untouched()
    // qemu-img is held to its pin too, before it can be spawned
    assert.throws(() => qemuImg(L, ['--version']), /^Error: VM\.QEMU_BINARY_ABSENT:qemu-img\.exe$/)
    writeFileSync(L.qemuImg, 'MZ not the pinned qemu-img')
    assert.throws(() => qemuImg(L, ['--version']), /^Error: VM\.QEMU_BINARY_DIGEST_MISMATCH:qemu-img\.exe$/)
    assert.throws(() => createOverlay(L, path.join(W.dir, 'o.qcow2'), path.join(W.dir, 'b.qcow2'), 1), /VM\.QEMU_BINARY_DIGEST_MISMATCH:qemu-img\.exe/)
    assert.throws(() => assertQemuBinary(L, 'qemu-img.exe', { qemu_binaries: null }), /^Error: VM\.NO_QEMU_BINARY_PIN$/)
    untouched()
  } finally { rmSync(d, { recursive: true, force: true }) }
})

test('review N1: a malformed percent-escape in a login URL aborts and kills ssh; nothing escapes the relay', () => {
  const run = (chunks, { end = true } = {}) => { const out = []; let killed = 0; let ab = null; const r = createLoginRelay({ write: (t) => out.push(t), kill: () => { killed += 1 }, onAbort: (p) => { ab = p } }); for (const c of chunks) r.push(c); if (end) r.end(); return { r, text: out.join(''), killed, ab } }
  for (const line of ['Open https://claude.ai/oauth/authorize?state=%E0%A4%A\n', 'Open https://claude.ai/oauth/authorize?code=%\n', 'https://claude.ai/x?%\n']) {
    const x = run([line]); assert.deepEqual(x.ab, ['LOGIN.URL_UNPARSABLE'], line); assert.equal(x.killed, 1, `${line}: ssh is killed exactly once`); assert.equal(x.text, '', `${line}: nothing is displayed`)
    x.r.push('harmless\n'); x.r.end(); assert.equal(x.killed, 1); assert.deepEqual(x.r.aborted(), ['LOGIN.URL_UNPARSABLE'], 'the abort is final')
  }
  const split = run(['Open https://claude.ai/oauth/auth', 'orize?state=%E0%A4%A\n', 'more\n']); assert.deepEqual(split.ab, ['LOGIN.URL_UNPARSABLE']); assert.equal(split.killed, 1); assert.ok(!split.text.includes('%E0'), split.text)
  const tail = run(['Open https://claude.ai/oauth/authorize?state=%E0%A4%A']); assert.deepEqual(tail.ab, ['LOGIN.URL_UNPARSABLE'], 'the unfinished final fragment is checked too'); assert.equal(tail.text, '')
  // a well-formed escape is still fine
  const fine = run(['Open https://claude.ai/oauth/authorize?scope=user%3Ainference\n']); assert.equal(fine.ab, null); assert.equal(fine.killed, 0); assert.match(fine.text, /user%3Ainference/)
  // a relay whose kill and abort callback both throw is still aborted and still shows nothing
  const shown = []; let attempts = 0
  const r = createLoginRelay({ write: (t) => shown.push(t), kill: () => { attempts += 1; throw new Error('ssh already gone') }, onAbort: () => { throw new Error('reporter broke') } })
  assert.doesNotThrow(() => r.push('Open https://claude.ai/oauth/authorize?state=%E0%A4%A\n'))
  assert.deepEqual(r.aborted(), ['LOGIN.URL_UNPARSABLE']); assert.equal(attempts, 1)
  assert.doesNotThrow(() => { r.push('after\n'); r.end() }); assert.deepEqual(shown, [], 'nothing reaches the display, before or after'); assert.deepEqual(r.aborted(), ['LOGIN.URL_UNPARSABLE']); assert.equal(attempts, 1)
})

const relayRun = (chunks, { end = true } = {}) => { const out = []; let killed = 0; let ab = null; const r = createLoginRelay({ write: (t) => out.push(t), kill: () => { killed += 1 }, onAbort: (p) => { ab = p } }); for (const c of chunks) r.push(c); if (end) r.end(); return { r, text: out.join(''), killed, ab } }

test('review P2-1: a lone carriage return never reaches the display, so the guest cannot compose an unchecked URL by overwriting the line', () => {
  assert.equal(sanitizeTerminal('a\rb'), 'a\nb'); assert.equal(sanitizeTerminal('a\r\nb'), 'a\r\nb', 'CRLF is kept'); assert.equal(sanitizeTerminal('a\r'), 'a\n'); assert.equal(sanitizeTerminal('a\r\r\nb'), 'a\n\r\nb')
  const attack = relayRun(['        evil.example/login\rhttps://\n'])
  assert.ok(attack.ab, 'the composed link text (a bare https:// after the overwritten line) is refused'); assert.equal(attack.text, ''); assert.equal(attack.killed, 1)
  const benign = relayRun(['        some text:\rhttps://claude.ai/ok\n'])
  assert.equal(benign.ab, null); assert.ok(!benign.text.includes('\r'), 'no lone CR is displayed'); assert.equal(benign.text, '        some text:\nhttps://claude.ai/ok\n', 'what is shown is exactly what was checked: two separate lines, nothing composes into a link')
  // the same trick hiding a create_api_key / foreign URL behind a harmless prefix is checked as the URL it is
  for (const line of ['safe text\rhttps://platform.claude.com/oauth/authorize?scope=org:create_api_key\n', 'safe text\rhttps://evil.example/login\n', 'https://claude.ai/ok        \rhttps://evil.example/x\n']) { const x = relayRun([line]); assert.ok(x.ab, line); assert.equal(x.killed, 1); assert.equal(x.text, '') }
  // a CR at the end of one chunk and the LF in the next never leaves a CR to overwrite anything
  const split = relayRun(['https://claude.ai/oauth/authorize?scope=user:inference\r', '\n', 'Paste code here:']); assert.equal(split.ab, null); assert.ok(!/\r(?!\n)/.test(split.text), JSON.stringify(split.text))
})

test('review P2-2/P2-4: every scheme-like token is a URL start of its own — inside another URL and after a word character', () => {
  const embedded = relayRun(['https://claude.ai/x#(https://platform.claude.com/oauth/authorize?scope=org:create_api_key\n'])
  assert.ok(embedded.ab?.includes('LOGIN.API_KEY_SCOPE_REQUESTED'), 'the inner URL is checked on its own'); assert.equal(embedded.killed, 1); assert.equal(embedded.text, '')
  const innerHost = relayRun(['https://claude.ai/x?next=(https://evil.example/y\n']); assert.ok(innerHost.ab?.some((p) => p.startsWith('LOGIN.URL_HOST_NOT_ALLOWED:evil.example')))
  for (const line of ['_https://evil.example/x\n', '1https://evil.example/x\n', '1https:/evil.example/x\n', 'ahttps://evil.example/x\n', 'see=https://evil.example/x\n', '(https://evil.example/x)\n']) {
    const x = relayRun([line]); assert.ok(x.ab?.length > 0, line); assert.equal(x.killed, 1, line); assert.equal(x.text, '', line)
  }
  assert.ok(loginOutputProblems('xhttps://claude.ai/x').includes('LOGIN.URL_NOT_HTTPS'), 'a longer scheme word is another scheme, refused')
  assert.ok(loginOutputProblems('x ftp://claude.ai/x').includes('LOGIN.URL_NOT_HTTPS'))
  // regression: ordinary allowed URLs (plain, with an allowed URL inside, with scope names containing a colon) still pass unchanged
  for (const ok of ['Open https://claude.ai/oauth/authorize?scope=user:inference&state=a_b-1\n', 'https://claude.ai/x?next=https://platform.claude.com/y\n', 'Visit (https://claude.com/login) now\n', 'HTTPS://CLAUDE.AI/x\n']) { const x = relayRun([ok]); assert.equal(x.ab, null, ok); assert.equal(x.text, ok, ok) }
  // linear behaviour on a hostile long run (no nested quantifier backtracking)
  const t0 = Date.now(); loginOutputProblems(`${'a'.repeat(8000)}\n${'https:'.repeat(1300)}\n${'a1+.-'.repeat(1600)}`); assert.ok(Date.now() - t0 < 2000)
})

test('review P2-3: Unicode format characters and line separators are stripped before checking and display; a URL split by one is checked as it is displayed', () => {
  assert.equal(sanitizeTerminal('a\u202Eb\u200Bc\uFEFFd\u2066e\u2069f\u2028g\u2029h'), 'abcdefgh')
  const shown = relayRun(['Code: \u202Eabc\u200Bdef\uFEFF ok\n']); assert.equal(shown.ab, null); assert.equal(shown.text, 'Code: abcdef ok\n', 'displayed without the hidden characters')
  // fail-closed choice: the characters are REMOVED, so what is validated and shown is the joined URL. A split allowed URL therefore validates as the allowed URL it displays as, and a split foreign host aborts.
  const split = relayRun(['https://claude.ai/o\u200Bauth/author\u202Eize?scope=user:inference\n']); assert.equal(split.ab, null); assert.equal(split.text, 'https://claude.ai/oauth/authorize?scope=user:inference\n')
  const bad = relayRun(['https://evil\u200B.example/x\n']); assert.ok(bad.ab?.some((p) => p.startsWith('LOGIN.URL_HOST_NOT_ALLOWED')), JSON.stringify(bad.ab)); assert.equal(bad.text, '')
  const sneaky = relayRun(['https://claude.ai\u200B.evil.example/x\n']); assert.ok(sneaky.ab, 'the zero-width character cannot turn a foreign host into an allowed-looking one'); assert.equal(sneaky.text, '')
  const scheme = relayRun(['ht\u200Btps://evil.example/x\n']); assert.ok(scheme.ab, 'a scheme split by a zero-width character is checked as https'); assert.equal(scheme.text, '')
})

test('vm-backend vm.start verifies the QEMU executable against its pin before the native job is started (source guard: the backend needs a policy authority no test can mint)', () => {
  const src = readFileSync(new URL('../transports/supervisor/vm-backend.mjs', import.meta.url), 'utf8').replace(/\/\/[^\n]*/g, '')
  const start = src.indexOf('async start({ instanceId })'); const job = src.indexOf('startNativeJob({ pin: jobPin, jobId: \'dh3-worker-vm\'', start); const check = src.indexOf("assertQemuBinary(L, 'qemu-system-x86_64.exe')", start)
  assert.ok(start > 0 && job > start, 'the VM start is where it was'); assert.ok(check > start && check < job, 'the pin check runs before the VM job is started')
  assert.match(src.slice(check - 6, job), /^try \{ assertQemuBinary\(L, 'qemu-system-x86_64\.exe'\) \} catch \(e\) \{ return \{ ok: false, code: /, 'a failed check returns a refusal and never falls through to the launch')
})

test('review P2-9: a URL that only exists across soft-wrapped rows is checked — rows are joined WITHOUT their line break; a bare scheme at the end of a row is refused', () => {
  const W = 'x'.repeat(40)
  // the host continues on the next row
  for (const [a, b] of [[`${W} https://claude.ai`, '.evil.example/login'], [`${W} https://`, 'evil.example/login'], [`${W} https://claude.ai/oauth/authorize?scope=org`, ':create_api_key'], [`${W} http`, 's://evil.example/x'], [`${W} https://claude.ai/ok`, '?next=(https://evil.example/']]) {
    for (const chunks of [[`${a}\n${b}\n`], [`${a}\n`, `${b}\n`]]) { const x = relayRun(chunks); assert.ok(x.ab?.length > 0, JSON.stringify([a, b, chunks.length])); assert.equal(x.killed, 1) }
  }
  // a URL wrapped over THREE rows, each row shown on its own: the first row stays in the rolling tail
  const three = relayRun([`${W} https://claude.ai\n`, `${'.evil.example/'}${'a'.repeat(60)}\n`, '?scope=org:create_api_key\n']); assert.ok(three.ab?.length > 0); assert.equal(three.killed, 1)
  // a bare scheme with no URL body (end of the text) is a problem, not skipped
  for (const t of ['see https://', 'see http://\n', 'see https:', 'x https:\\\\']) assert.ok(loginOutputProblems(t).includes('LOGIN.URL_UNPARSABLE'), t)
  const bare = relayRun(['Open https://\n']); assert.ok(bare.ab?.length > 0); assert.equal(bare.text, '')
  assert.deepEqual(loginOutputProblems('use https: for it'), [], 'prose that merely mentions the scheme is not a bare URL')
  // regression: the real shape of the login — the authorize URL on its own line followed by ordinary prompt text — still passes, also when the lines arrive piece by piece and the tail rolls
  const url = 'https://claude.ai/oauth/authorize?code=true&client_id=abc&response_type=code&scope=user:inference&state=a_b-1'
  for (const chunks of [[`Opening browser to sign in\nIf the browser did not open, visit: ${url}\nPaste code here if prompted > `], [`Browser did not open? Use the url below to sign in\n\n${url}\n\nPaste code here if prompted > `], ['Use the url below:\n', `${url}\n`, 'Paste code here if prompted > '], ['Please visit:\n', `${url}\n`, 'Paste code here:']]) {
    const x = relayRun(chunks); assert.equal(x.ab, null, JSON.stringify(chunks)); assert.equal(x.killed, 0); assert.equal(x.text, chunks.join(''))
  }
  const long = relayRun(Array.from({ length: 60 }, (_, i) => `ordinary line number ${i} of the sign-in help text\n`).concat(['Use the link below:\n', `${url}\n`, 'Paste code here:'])); assert.equal(long.ab, null, 'a long ordinary output passes')
  // KNOWN STRICTNESS of the join model (see the model comment in login-relay.mjs): a row that ENDS IN A LETTER followed directly (single row break) by a row that starts with a URL joins into one token (`belowhttps://...`),
  // which is refused as another scheme. With punctuation or a blank row between, or the URL on the same row, it passes. Pinned here so a change of this behaviour is a deliberate decision.
  for (const chunks of [[`Please visit the page at\n${url}\n`], ['Use the url below\n', `${url}\n`], ['Please visit\n', `${url}\n`, 'Paste code here:']]) assert.ok(relayRun(chunks).ab?.includes('LOGIN.URL_NOT_HTTPS'), JSON.stringify(chunks))
  assert.equal(relayRun([`Please visit the page at\n\n${url}\n`]).ab, null, 'a blank row between is a break'); assert.equal(relayRun([`Please visit the page at ${url}\n`]).ab, null)
})

test('review P2-4: every inner http(s) start is validated — the scheme-word scan can no longer swallow it', () => {
  for (const line of ['ahttps:/evil.example/x\n', 'Openhttps:/evil.example/login\n', 'Openhttps:evil.example/login\n', 'x.https:\\\\evil.example/login\n', 'Open1https:/evil.example/login\n']) { const x = relayRun([line]); assert.ok(x.ab?.some((p) => p.startsWith('LOGIN.URL_HOST_NOT_ALLOWED') || p === 'LOGIN.URL_NOT_HTTPS'), `${line} ${JSON.stringify(x.ab)}`); assert.equal(x.text, '') }
  assert.deepEqual(loginOutputProblems('Openhttps:/claude.ai/x'), [], 'an allowed host behind a glued prefix is still an allowed URL')
})

test('review P2-9 consistency: pass 2 reads URLs with exactly the pattern pass 1 matches (edit one copy alone and this fails), and the in-guest help command is bounded by timeout', () => {
  const src = readFileSync(new URL('../runtime/login-relay.mjs', import.meta.url), 'utf8')
  const pass1 = /matchAll\(\/\\b(\(\?:.*?\))\/gi\)/.exec(src)?.[1]; const at = /const URL_AT = \/(\(\?:.*?\))\/iy/.exec(src)?.[1]
  assert.ok(pass1 && at, 'both patterns are found'); assert.equal(pass1, at, 'pass 2 skips a boundary start only because pass 1 validated the same span with the same pattern')
  assert.equal(src.split(pass1).length - 1, 2, 'exactly the two copies exist')
  const acc = readFileSync(new URL('../isolation/acceptance.mjs', import.meta.url), 'utf8')
  assert.ok(acc.includes('HOME="$d" timeout -k 5 60 /opt/patelrep-claude/bin/claude --help;'), 'the guest help runs under the in-guest timeout wrapper, with the temporary HOME')
  assert.ok(acc.indexOf('timeout -k 5 60 /opt/patelrep-claude/bin/claude --help') < acc.indexOf("proxy = await startEgressProxy"), 'and it runs before the egress channel exists')
})

test('review P2-9b: an open URL run is carried WHOLE across chunks (a run longer than any fixed tail keeps its scheme row); a run over the 8 KiB cap aborts; blank and indented rows end a run', () => {
  // the exact attack: an allowed-host URL padded with dot segments past 1024 characters, ending at the margin; the continuation comes in a SEPARATE chunk
  const row1 = `https://platform.claude.com${'/.'.repeat(600)}/oauth/authorize\n`; assert.ok(row1.length > 1024 && row1.length < 8192)
  assert.deepEqual(loginOutputProblems(row1), [], 'passes alone'); assert.deepEqual(loginOutputProblems('?code=true&client_id=abc&scope=org:create_api_key\n'), [], 'and so does the continuation alone')
  const attack = relayRun([row1, '?code=true&client_id=abc&scope=org:create_api_key\n']); assert.ok(attack.ab?.includes('LOGIN.API_KEY_SCOPE_REQUESTED'), JSON.stringify(attack.ab)); assert.equal(attack.killed, 1); assert.equal(attack.text, row1, 'the first row was shown before the continuation arrived; nothing after it')
  const oneChunk = relayRun([`${row1}?code=true&client_id=abc&scope=org:create_api_key\n`]); assert.ok(oneChunk.ab?.includes('LOGIN.API_KEY_SCOPE_REQUESTED'))
  // several rows each longer than the old tail, the run stays open over all of them
  const rows = ['https://claude.ai', `/${'a/'.repeat(500)}`, `${'b/'.repeat(500)}`, '?scope=org:create_api_key'].map((r) => `${r}\n`); const many = relayRun(rows); assert.ok(many.ab?.includes('LOGIN.API_KEY_SCOPE_REQUESTED'), JSON.stringify(many.ab))
  // the cap: an open run over MAX_LOGIN_LINE aborts (fail closed, the existing code), in separate chunks and in one
  const big = `https://claude.ai/${'a'.repeat(8000)}\n`; assert.ok(big.length < 8192 && loginOutputProblems(big).length === 0)
  const capped = relayRun([big, `${'b'.repeat(500)}\n`]); assert.deepEqual(capped.ab, ['LOGIN.LINE_TOO_LONG']); assert.equal(capped.killed, 1)
  assert.deepEqual(relayRun([`${big}${'b'.repeat(500)}\n`]).ab, ['LOGIN.LINE_TOO_LONG'], 'the same two rows in ONE chunk are over the cap too')
  assert.deepEqual(relayRun([big, `${'b'.repeat(100)}\n`]).ab, null, 'a run under the cap is fine'); assert.deepEqual(relayRun([`${big}${'b'.repeat(100)}\n`]).ab, null)
  // a blank row, a row starting with white space, or a row that does not continue the run closes it (and the run is dropped)
  for (const chunks of [['https://claude.ai\n', '\n', '.evil.example/login\n'], ['https://claude.ai\n\n.evil.example/login\n'], ['https://claude.ai\n', '  .evil.example/login\n'], ['https://claude.ai/ok\n', 'plain prose here\n', '.evil.example/x?scope=org:create_api_key\n']]) {
    const x = relayRun(chunks); assert.equal(x.ab, null, JSON.stringify(chunks)); assert.equal(x.killed, 0)
  }
  assert.ok(relayRun(['https://claude.ai\n', '.evil.example/login\n']).ab?.length > 0, 'without the blank row the continuation is joined')
  // the legitimate login layouts (also piece by piece) still pass, with the run carried and dropped as it goes
  const url = 'https://claude.ai/oauth/authorize?code=true&client_id=abc&response_type=code&scope=user:inference&state=a_b-1'
  for (const chunks of [['Opening browser to sign in\n', `If the browser did not open, visit: ${url}\n`, 'Paste code here if prompted > '], ['Use the url below\n', '\n', `${url}\n`, '\n', 'Paste code here:'], [`${url}\n`, 'Paste code here:'], ['Please visit:\n', `${url}\n`, 'Paste code here if prompted > ']]) {
    const x = relayRun(chunks); assert.equal(x.ab, null, JSON.stringify(chunks)); assert.equal(x.text, chunks.join(''))
  }
})

test('join model: every displayed piece is checked against the carried trailing token (rows join, blank rows and white space break), however the output is cut into pieces', () => {
  const W = 'x'.repeat(40); const authorize = 'https://platform.claude.com/oauth/authorize'
  // (a) the reviewer's attack: the continuation arrives as pieces WITHOUT a line break after the first piece's row
  const three = relayRun([`${authorize}\n`, '?code=true&client_id=abc', '&scope=org:create_api_key']); assert.ok(three.ab?.includes('LOGIN.API_KEY_SCOPE_REQUESTED'), JSON.stringify(three.ab)); assert.equal(three.killed, 1); assert.equal(three.text, `${authorize}\n?code=true&client_id=abc`, 'nothing of the forbidden piece was displayed')
  // (b) the same cut into 1-3 character pieces
  const tail = '?code=true&client_id=abc&scope=org:create_api_key'; const pieces = []; for (let i = 0, n = 1; i < tail.length; i += n, n = (n % 3) + 1) pieces.push(tail.slice(i, i + n))
  const tiny = relayRun([`${authorize}\n`, ...pieces]); assert.ok(tiny.ab?.includes('LOGIN.API_KEY_SCOPE_REQUESTED'), JSON.stringify(tiny.ab)); assert.ok(!tiny.text.includes('create_api_key'))
  const tiny2 = relayRun(`${authorize}\n${tail}\n`.split('')); assert.ok(tiny2.ab?.includes('LOGIN.API_KEY_SCOPE_REQUESTED'), 'one character at a time')
  // (c) every earlier join attack still aborts, whatever the cut
  const attacks = [
    [`${W} https://claude.ai\n`, '.evil.example/login\n'], [`${W} https://\n`, 'evil.example/login\n'], [`${W} https://claude.ai\n`, '@evil.example/x\n'], [`${W} https://claude.ai/ok\n`, '?next=(https://evil.example/\n'],
    [`https://platform.claude.com${'/.'.repeat(600)}/oauth/authorize\n`, '?code=true&client_id=abc&scope=org:create_api_key\n'], // the >1024 run
    ['        evil.example/login\rhttps://\n'], ['https://claude.ai/x#(https://platform.claude.com/oauth/authorize?scope=org:create_api_key\n'],
    ['ht\u200Btps://evil.example/x\n'], ['https://claude.ai\u200B.evil.example/x\n'], ['Open https://claude.ai\u200B@evil.example/\n'], ['_https://evil.example/x\n'], ['Openhttps:/evil.example/login\n'],
  ]
  for (const chunks of attacks) for (const cut of [chunks, [chunks.join('')], chunks.join('').split('')]) { const x = relayRun(cut); assert.ok(x.ab?.length > 0, JSON.stringify(chunks)); assert.equal(x.killed, 1) }
  // (d) the carried token is capped: a token growing past 8 KiB across many small pieces aborts with the line-limit code
  const grow = relayRun(['https://claude.ai/a\n', ...Array.from({ length: 100 }, () => 'a'.repeat(100))]); assert.deepEqual(grow.ab, ['LOGIN.LINE_TOO_LONG']); assert.equal(grow.killed, 1)
  const growRows = relayRun(Array.from({ length: 12 }, () => `${'a'.repeat(1000)}\n`)); assert.deepEqual(growRows.ab, ['LOGIN.LINE_TOO_LONG'], 'rows that join into one run over the cap')
  assert.equal(relayRun(Array.from({ length: 7 }, () => `${'a'.repeat(1000)}\n`)).ab, null, 'a token under the cap is fine')
  // (e) a blank row (or white space) breaks the token: a terminal link cannot cross it, so these do NOT abort
  for (const chunks of [['https://claude.ai/ok\n', '\n', '?scope=org:create_api_key\n'], ['https://claude.ai/ok\n\n?scope=org:create_api_key\n'], ['https://claude.ai/ok\n', '   \n', '?scope=org:create_api_key\n'], ['https://claude.ai/ok\r\n\r\n?scope=org:create_api_key\r\n'], ['https://claude.ai/ok ', '?scope=org:create_api_key'], ['https://claude.ai/ok\n', ' ?scope=org:create_api_key\n'], ['https://claude.ai/ok\n', '\t.evil.example/x\n']]) {
    const x = relayRun(chunks); assert.equal(x.ab, null, JSON.stringify(chunks)); assert.equal(x.text, chunks.join(''))
  }
  // ... but a single row break joins
  assert.ok(relayRun(['https://claude.ai/ok\n', '?scope=org:create_api_key\n']).ab?.includes('LOGIN.API_KEY_SCOPE_REQUESTED'))
  // (f) legitimate layouts pass in one chunk, piece by piece and character by character; the authorize URL followed directly by prompt text is joined into the token and keeps the allowed host
  const url = 'https://claude.ai/oauth/authorize?code=true&client_id=abc&response_type=code&scope=user:inference&state=a_b-1'
  for (const chunks of [[`If the browser did not open, visit: ${url}\nPaste code here if prompted > `], [`${url}\nPaste code here if prompted > `], [`Use the url below:\n${url}\n\nPaste code here:`], [`Opening browser to sign in\nIf the browser did not open, visit: ${url}\n`, 'Paste code here if prompted > ']]) {
    for (const cut of [chunks, [chunks.join('')], chunks.join('').split('')]) { const x = relayRun(cut); assert.equal(x.ab, null, JSON.stringify(chunks)); assert.equal(x.text, chunks.join('')) }
  }
  // the checks are cheap: a long hostile run of scheme-like starts under the cap
  const t0 = Date.now(); relayRun([`${'https:'.repeat(1300)}\n`]); relayRun(['a'.repeat(8000), '\n', 'b'.repeat(8000), '\n']); assert.ok(Date.now() - t0 < 3000)
})
