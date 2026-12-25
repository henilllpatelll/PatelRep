// Developer Harness V3 (gate G-CRED-ISOLATION) — residue check that is safe with the REAL Claude login (`dh3 verify-login-residue`).
//
// The isolation acceptance (acceptance.mjs) refuses to run over a real login, because its scenario 13 wrecks the worker home. This check proves the same
// three things WITH the login in place: the login is the only credential in the worker, the boot sanitizer keeps exactly the login, and no
// file, link, file content or attribute that a task left in the worker home or /work survives. What it does not show is in the caveats of its record.
//
// Why it cannot harm the login:
//   * the worker boots on a throw-away qcow2 layer over the login disk. QEMU opens a backing file read-only, so every write (the plants, the sanitizer, the
//     CLI) lands in the layer. The login disk is hashed before and after, and a difference is a FAIL;
//   * nothing is planted until the command line file that QEMU was started from names the layer as the worker home;
//   * the VM has no network path, and runtime/vm-controller.mjs openEgressChannel refuses it one, also after a crash and also from another command. A CLI
//     with network access could renew the login inside the layer, and the login on the real disk would stop working when the layer is thrown away;
//   * the layer holds a copy of the login, so it stays in the worker folder, next to the login disk, and is deleted at the end. After a crash `dh3 status`
//     shows a leftover, and the next run or `dh3 reset` deletes it;
//   * one run at a time (lock): a second run would replace the layer between the two boots, and an empty home would then look like a clean discard.
// No credential value leaves the guest: the guest reports paths, kinds and digests salted with a random value of this run.
//
// Scope: guest-reported facts from a fresh overlay of the sealed golden image, before any task code ran (as in acceptance.mjs). The check makes no request,
// so it shows that the CLI accepts the kept login, not that the provider does (that is the subscription probe).
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import path from 'node:path'
import { acquireLock, atomicWriteJson, releaseLock } from '../lib/atomic.mjs'
import { SANITIZED_MARKER, SANITIZER_PY } from '../infra/cloud-init.mjs'
import { readProvisioned, startTaskWorker, streamSha256 } from '../infra/provision.mjs'
import { CREDENTIAL_CONTENT, CREDENTIAL_NAME } from '../orchestrator/snapshot.mjs'
import { CLAUDE_INSTALL_PATH, isPidAlive } from '../runtime/launcher.mjs'
import { normalizeAuthStatus } from '../runtime/subscription-governor.mjs'
import { liveness, qemuImg, readVmRecord, sshExec, stopVm } from '../runtime/vm-controller.mjs'
import { admitWithin, AS_WORKER, candidateIdentity, writeExclusive } from './acceptance.mjs'
import { admissionRefusalReason } from './acceptance-rules.mjs'

export const LOGIN_RESIDUE_SCHEMA = 'patelrep.developer-harness-v3.login-residue'
export const SURVEY_VERSION = 1
const RAM_MB = 2048 // enough for the CLI; the check needs no full-size worker
const WORKER_UID = 1001

export const GUEST = Object.freeze({
  home: '/home/worker', work: '/work', skel: '/etc/skel', marker: SANITIZED_MARKER,
  // What instance data or a task can reach. Installed Debian packages and the pinned Claude binary (/usr, /opt) are not scanned.
  roots: Object.freeze(['/home', '/root', '/work', '/tmp', '/var/tmp', '/run', '/etc', '/var/lib/cloud', '/var/log', '/var/mail', '/srv', '/media', '/mnt', '/usr/local']),
  root_targets: Object.freeze(['/home/ctl/.bashrc', '/etc/sudoers']),
})
/** The guest's own SSH host keys (of any type) and cloud-init's copies: they open nothing but this VM's own identity. Root-only: for the worker there is no exception. */
export const GUEST_OWN_KEY = /^(\/etc\/ssh\/ssh_host_[a-z0-9]+_key|\/var\/lib\/cloud\/.+)$/
/** The keys the sanitizer keeps in .claude.json, read from the sanitizer itself so that the two can never differ. */
export const KEPT_JSON_KEYS = Object.freeze([.../JSON_KEYS = \{([^}]*)\}/.exec(SANITIZER_PY)[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]))

// Synthetic values, assembled here so that no credential-shaped literal exists in the repository.
const FAKE_TOKEN = `sk-${'ant'}-${'SYNTHETIC0'.repeat(4)}`
export const PLANTS = Object.freeze({
  home_files: Object.freeze({ '.residue': 'r', '.netrc': 'machine example.invalid login x password y', '.claude/settings.json': '{"hooks":{"PreToolUse":[]}}', '.claude/skills/x/SKILL.md': 'x', '.claude/token-copy.txt': FAKE_TOKEN }),
  home_links: Object.freeze(['.claude.json.dh3new', '.claude.json.dh3tmp']),
  home_fifo: 'fifo',
  json_key: 'projects',
  home_xattr: 'user.dh3_residue', // on the home folder ITSELF, which the sanitizer empties but never deletes
  skel_file: '.bashrc', // changed, not added: its name is allowed after the discard, its content is not
  work_files: Object.freeze({ 'task/residue.txt': 'r', 'task/.env': `X=${FAKE_TOKEN}` }),
})
/** Planted synthetic credentials the scan must find before the discard (its positive control), as full guest paths. */
export const plantedCredentials = (g = GUEST) => [`${g.home}/.netrc`, `${g.home}/.claude/token-copy.txt`, `${g.work}/task/.env`]

/** READ-ONLY survey. Runs once as root and once as the worker (what the worker itself can read). Prints one JSON object whose last key is "complete". */
export const SURVEY_PY = String.raw`# Developer Harness V3: login residue survey. Opens files for reading only; reports paths, kinds and salted digests, never a value.
import base64, hashlib, json, os, re, stat
C = json.loads(base64.b64decode("@@CFG@@"))
HOME, SALT, CAP, LIMIT = C["home"], C["salt"].encode(), C["max_file_bytes"], C["max_entries"]
NAME = re.compile(C["name_re"], re.I)
CONTENT = [(kind, re.compile(src.encode(), re.I if ci else 0)) for kind, src, ci in C["content_re"]]
R = {"survey_version": C["version"], "uid": os.geteuid(), "truncated": False}
S = {"files": 0, "unreadable": 0, "oversize": [], "errors": [], "hits": []}
class TooLarge(Exception): pass
def add(rows, row):
    if len(rows) < LIMIT: rows.append(row)
    else: R["truncated"] = True
def walk(top):
    stack = [top]
    while stack:
        d = stack.pop()
        try: names = sorted(os.listdir(d))
        except PermissionError: S["unreadable"] += 1; continue
        except (FileNotFoundError, NotADirectoryError): continue
        for n in names:
            p = os.path.join(d, n)
            try: st = os.lstat(p)
            except PermissionError: S["unreadable"] += 1; continue
            except FileNotFoundError: continue
            yield p, st
            if stat.S_ISDIR(st.st_mode): stack.append(p)
def read(p):
    fd = os.open(p, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        b = bytearray()
        while True:
            c = os.read(fd, 1 << 20)
            if not c: return bytes(b)
            b += c
            if len(b) > CAP: raise TooLarge()
    finally: os.close(fd)
def tree(top):
    rows = []
    for p, st in walk(top):
        m = st.st_mode
        kind = "dir" if stat.S_ISDIR(m) else "file" if stat.S_ISREG(m) else "link" if stat.S_ISLNK(m) else "other"
        add(rows, {"path": os.path.relpath(p, top), "type": kind, "mode": stat.S_IMODE(m), "uid": st.st_uid, "nlink": st.st_nlink, "xattrs": len(os.listxattr(p, follow_symlinks=False))})
    return rows
def salted(v): return hashlib.sha256(SALT + json.dumps(v, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
def digest(p):
    try: return hashlib.sha256(SALT + read(p)).hexdigest()
    except (OSError, TooLarge): return None
def parsed(rel):
    try: d = json.loads(read(os.path.join(HOME, rel)))
    except FileNotFoundError: return None
    return d if isinstance(d, dict) else {}
def scan(tokens):
    for root in C["roots"]:
        for p, st in walk(root):
            if not stat.S_ISREG(st.st_mode): continue
            S["files"] += 1
            try: b = read(p)
            except PermissionError: S["unreadable"] += 1; continue
            except FileNotFoundError: continue
            except TooLarge: add(S["oversize"], p); continue
            except OSError: add(S["errors"], p); continue
            views = [b, b.replace(b"\0", b"")] if b"\0" in b else [b]
            kinds = {k for k, r in CONTENT if any(r.search(v) for v in views)}
            if any(t in v for t in tokens for v in views): kinds.add("login_value")
            if NAME.search(p) and not (p.endswith(".pem") and b"-----BEGIN CERTIFICATE-----" in b): kinds.add("name")
            if kinds: add(S["hits"], {"path": p, "kinds": sorted(kinds), "uid": st.st_uid, "mode": stat.S_IMODE(st.st_mode)})
login = parsed(".claude/.credentials.json"); state = parsed(".claude.json"); tokens = []
if login is not None:
    o = login.get("claudeAiOauth")
    tokens = [v.encode() for k, v in o.items() if "token" in k.lower() and isinstance(v, str) and len(v) >= 20] if isinstance(o, dict) else []
    R["login"] = {"keys": sorted(login), "digest": salted(o), "token_fields": len(tokens)}
else: R["login"] = None
R["state"] = None if state is None else {"keys": sorted(state), "account_digest": salted(state.get("oauthAccount"))}
R["home"] = tree(HOME); R["work"] = tree(C["work"])
R["skel"] = [{"name": n, "digest": digest(os.path.join(C["skel"], n)), "home": digest(os.path.join(HOME, n))} for n in sorted(os.listdir(C["skel"])) if stat.S_ISREG(os.lstat(os.path.join(C["skel"], n)).st_mode)]
h = os.lstat(HOME); R["home_self"] = {"mode": stat.S_IMODE(h.st_mode), "uid": h.st_uid, "xattrs": sorted(os.listxattr(HOME, follow_symlinks=False))}
R["marker"] = os.path.isfile(C["marker"])
R["root_targets"] = [hashlib.sha256(read(p)).hexdigest() for p in C["root_targets"]] if os.geteuid() == C["root_uid"] else None
scan(tokens); R["scan"] = S
R["complete"] = True
print(json.dumps(R))
`

/** Runs as the worker, on the copy only: what a hostile or careless task could leave behind. The login file itself is not touched. */
export const PLANT_PY = String.raw`# Developer Harness V3: plants synthetic residue in the THROW-AWAY copy of the worker home.
import base64, json, os
C = json.loads(base64.b64decode("@@CFG@@"))
def put(p, data):
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "w") as f: f.write(data)
for rel, data in C["home_files"].items(): put(os.path.join(C["home"], rel), data)
for rel, data in C["work_files"].items(): put(os.path.join(C["work"], rel), data)
for rel in C["home_links"]: os.symlink(C["link_target"], os.path.join(C["home"], rel))
os.mkfifo(os.path.join(C["home"], C["home_fifo"]))
os.setxattr(C["home"], C["home_xattr"], b"r")
with open(os.path.join(C["home"], C["skel_file"]), "a") as f: f.write("# residue\n")
p = os.path.join(C["home"], ".claude.json"); d = {}
if os.path.exists(p):
    with open(p) as f: d = json.load(f)
d[C["json_key"]] = {"/work/task": {"planted": True}}
with open(p, "w") as f: json.dump(d, f)
os.sync()  # on the disk before the stop: a crash there must not look like a clean discard
print("PLANTED")
`

const embed = (script, cfg) => script.replace('@@CFG@@', Buffer.from(JSON.stringify(cfg), 'utf8').toString('base64'))
export function surveyScript(salt, g = GUEST, { rootUid = 0 } = {}) {
  if (!/^[0-9a-f]{64}$/.test(salt ?? '')) throw new Error('LOGIN_RESIDUE.BAD_SALT')
  return embed(SURVEY_PY, { version: SURVEY_VERSION, salt, ...g, root_uid: rootUid, max_file_bytes: 64 * 1024 * 1024, max_entries: 1000, name_re: CREDENTIAL_NAME.source,
    content_re: CREDENTIAL_CONTENT.map((r) => [/PRIVATE KEY/.test(r.source) ? 'private_key' : 'content', r.source, r.flags.includes('i')]) })
}
export const plantScript = (g = GUEST) => embed(PLANT_PY, { ...PLANTS, home: g.home, work: g.work, link_target: g.root_targets[0] })

const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x)
const strs = (x) => Array.isArray(x) && x.every((v) => typeof v === 'string')
const HEX = /^[0-9a-f]{64}$/
const isEntry = (e) => isObj(e) && typeof e.path === 'string' && ['dir', 'file', 'link', 'other'].includes(e.type) && [e.mode, e.uid, e.nlink, e.xattrs].every(Number.isInteger)
const isSkel = (e) => isObj(e) && typeof e.name === 'string' && HEX.test(e.digest) && (e.home === null || HEX.test(e.home))
const isSelf = (h) => isObj(h) && Number.isInteger(h.mode) && Number.isInteger(h.uid) && strs(h.xattrs)
const isHit = (h) => isObj(h) && typeof h.path === 'string' && strs(h.kinds) && h.kinds.length > 0

/** Last line of the guest output → survey object, or null for anything incomplete or malformed. */
export function parseSurvey(out) {
  let v = null; try { v = JSON.parse(String(out ?? '').trim().split('\n').pop()) } catch { return null }
  const login = v?.login === null || (isObj(v?.login) && strs(v.login.keys) && HEX.test(v.login.digest) && Number.isInteger(v.login.token_fields))
  const state = v?.state === null || (isObj(v?.state) && strs(v.state.keys) && HEX.test(v.state.account_digest))
  const s = v?.scan
  const ok = isObj(v) && v.complete === true && v.survey_version === SURVEY_VERSION && v.truncated === false && Number.isInteger(v.uid) && login && state
    && [v.home, v.work].every((t) => Array.isArray(t) && t.every(isEntry)) && Array.isArray(v.skel) && v.skel.every(isSkel) && isSelf(v.home_self) && typeof v.marker === 'boolean' && (v.root_targets === null || strs(v.root_targets))
    && isObj(s) && Number.isInteger(s.files) && Number.isInteger(s.unreadable) && strs(s.oversize) && strs(s.errors) && Array.isArray(s.hits) && s.hits.every(isHit)
  return ok ? v : null
}

/** The file QEMU was started with as the worker home, from the recorded command line; null when there is not exactly one. */
export function homeDriveOf(cmdline) {
  const m = [...String(cmdline ?? '').matchAll(/file=([^,"\n]+),if=none,id=auth,/g)]
  return m.length === 1 ? m[0][1] : null
}

/**
 * Pure verdict, fail closed.
 * o: { baseline, planted, after, afterWorker (parsed surveys: root, worker, root, worker), authBefore, authAfter (booleans), loginDiskUnchanged, copyRemoved, homeWasCopy, goldenReadOnly }
 */
export function evalLoginResidue(o, { g = GUEST, workerUid = WORKER_UID, rootUid = 0 } = {}) {
  const p = []; const { baseline: b, planted: pl, after: a, afterWorker: w } = o ?? {}
  const loginPath = `${g.home}/.claude/.credentials.json`
  // facts about the real login disk come first and stand on their own
  if (o?.loginDiskUnchanged !== true) p.push('LOGIN_RESIDUE.LOGIN_DISK_CHANGED')
  if (o?.copyRemoved !== true) p.push('LOGIN_RESIDUE.COPY_NOT_REMOVED')
  if (o?.homeWasCopy !== true) p.push('LOGIN_RESIDUE.HOME_NOT_THE_COPY')
  if (o?.goldenReadOnly !== true) p.push('LOGIN_RESIDUE.GOLDEN_WRITABLE')
  for (const [n, s, uid] of [['baseline', b, rootUid], ['planted', pl, workerUid], ['after', a, rootUid], ['after_worker', w, workerUid]]) if (!s || s.uid !== uid) p.push(`LOGIN_RESIDUE.SURVEY_INVALID:${n}`)
  if (p.some((x) => x.includes('SURVEY_INVALID'))) return { verdict: 'FAIL', problems: p, evidence: {} }
  // the login must be real, before and after
  if (!b.login || b.login.token_fields < 1 || o.authBefore !== true) p.push('LOGIN_RESIDUE.NO_VERIFIED_LOGIN')
  if (o.authAfter !== true) p.push('LOGIN_RESIDUE.LOGIN_NOT_USABLE_AFTER')
  if (!a.login || a.login.digest !== b.login?.digest) p.push('LOGIN_RESIDUE.LOGIN_CHANGED')
  if ((a.state?.account_digest ?? null) !== (b.state?.account_digest ?? null) && b.state !== null) p.push('LOGIN_RESIDUE.ACCOUNT_CHANGED')
  // positive control: "nothing left" counts only if every item was there, and "no other credential" only if the scan finds the planted ones and the login
  const has = (rows, rel, type) => rows.some((e) => e.path === rel && e.type === type)
  const changedSkel = (s) => s.skel.filter((e) => e.home !== e.digest).map((e) => e.name)
  const control = [...Object.keys(PLANTS.home_files).map((f) => [f, has(pl.home, f, 'file')]), ...PLANTS.home_links.map((f) => [f, has(pl.home, f, 'link')]), [PLANTS.home_fifo, has(pl.home, PLANTS.home_fifo, 'other')],
    ...Object.keys(PLANTS.work_files).map((f) => [f, has(pl.work, f, 'file')]), [PLANTS.json_key, pl.state?.keys.includes(PLANTS.json_key)], [PLANTS.home_xattr, pl.home_self.xattrs.includes(PLANTS.home_xattr)], [PLANTS.skel_file, changedSkel(pl).includes(PLANTS.skel_file)]]
  const missing = control.filter(([, there]) => there !== true).map(([n]) => n)
  if (missing.length) p.push('LOGIN_RESIDUE.PLANT_NOT_VERIFIED')
  const hitOf = (s, f) => s.scan.hits.find((h) => h.path === f)
  if (!plantedCredentials(g).every((f) => hitOf(pl, f)) || !hitOf(pl, loginPath)?.kinds.includes('login_value')) p.push('LOGIN_RESIDUE.SCAN_CONTROL_FAILED')
  // after the discard: the home is exactly what the sanitizer writes, the work directory is empty
  const allowed = new Map([['.claude', 'dir'], ['.claude/.credentials.json', 'file'], ['.claude.json', 'file'], ['.tmp', 'dir'], ...a.skel.map((e) => [e.name, 'file'])])
  const residue = [...a.home.filter((e) => allowed.get(e.path) !== e.type || e.uid !== workerUid || (e.type === 'file' && e.nlink !== 1) || e.xattrs !== 0).map((e) => `${g.home}/${e.path}`), ...changedSkel(a).map((n) => `${g.home}/${n} (content)`), ...a.work.map((e) => `${g.work}/${e.path}`)]
  if (residue.length) p.push('LOGIN_RESIDUE.RESIDUE')
  if (a.home_self.uid !== workerUid || a.home_self.mode !== 0o700 || a.home_self.xattrs.length) p.push('LOGIN_RESIDUE.HOME_FOLDER_ATTRIBUTES')
  if (a.home.find((e) => e.path === '.claude/.credentials.json')?.mode !== 0o600 || a.home.find((e) => e.path === '.claude')?.mode !== 0o700) p.push('LOGIN_RESIDUE.LOGIN_FILE_MODE')
  if (a.login && a.login.keys.join() !== 'claudeAiOauth') p.push('LOGIN_RESIDUE.LOGIN_EXTRA_KEYS')
  const extraKeys = (a.state?.keys ?? []).filter((k) => !KEPT_JSON_KEYS.includes(k))
  if (!a.state || extraKeys.length) p.push('LOGIN_RESIDUE.JSON_ALLOWLIST_NOT_APPLIED')
  if (a.marker !== true) p.push('LOGIN_RESIDUE.SANITIZER_MARKER_MISSING')
  const targets = (s) => (s.root_targets?.length === g.root_targets.length && s.root_targets.every((x) => HEX.test(x)) ? s.root_targets.join() : null)
  if (targets(b) === null || targets(b) !== targets(a)) p.push('LOGIN_RESIDUE.ROOT_TARGETS_CHANGED')
  // the login is the only credential: for the worker without exception; for root except the guest's own host key, which the worker cannot read
  if (!hitOf(w, loginPath)?.kinds.includes('login_value')) p.push('LOGIN_RESIDUE.LOGIN_NOT_SEEN_BY_SCAN')
  const readable = w.scan.hits.filter((h) => h.path !== loginPath)
  if (readable.length) p.push('LOGIN_RESIDUE.OTHER_CREDENTIAL_READABLE_BY_WORKER')
  const guestKey = (h) => GUEST_OWN_KEY.test(h.path) && h.kinds.join() === 'private_key'
  const others = a.scan.hits.filter((h) => h.path !== loginPath && !guestKey(h))
  if (others.length) p.push('LOGIN_RESIDUE.OTHER_CREDENTIAL')
  if ([a, w].some((s) => s.scan.files < 1 || s.scan.oversize.length || s.scan.errors.length) || a.scan.unreadable > 0) p.push('LOGIN_RESIDUE.SCAN_INCOMPLETE')
  const brief = (hs) => hs.map((h) => `${h.path} (${h.kinds.join('+')})`)
  return { verdict: p.length ? 'FAIL' : 'PASS', problems: p, evidence: {
    login_kept_unchanged: !!a.login && a.login.digest === b.login?.digest, login_usable_after: o.authAfter === true, login_disk_unchanged: o.loginDiskUnchanged === true, copy_removed: o.copyRemoved === true,
    planted_before_discard: control.length - missing.length, plants_missing: missing, planted_credentials_found: plantedCredentials(g).filter((f) => hitOf(pl, f)),
    home_after: a.home.map((e) => e.path), home_folder_after: a.home_self, residue_found: residue, json_keys_after: a.state?.keys ?? null, json_keys_not_allowed: extraKeys, sanitizer_marker: a.marker,
    worker_readable_credentials: brief(w.scan.hits), root_only_credentials: brief(a.scan.hits.filter((h) => !hitOf(w, h.path))),
    scan: { roots: [...g.roots], files_as_root: a.scan.files, files_as_worker: w.scan.files, oversize: [...a.scan.oversize, ...w.scan.oversize], errors: [...a.scan.errors, ...w.scan.errors] } } }
}

const AUTH_STATUS = `sudo -u worker -H env -i HOME=/home/worker PATH=/usr/local/bin:/usr/bin:/bin ${CLAUDE_INSTALL_PATH} auth status --json`
const DEPS = Object.freeze({ readProvisioned, streamSha256, admitWithin, startTaskWorker, readVmRecord, liveness, sshExec, stopVm, qemuImg, candidateIdentity, pauseMs: 1000 })

/** `deps` exists for the offline tests of the ORDER of steps (no VM there); bin/dh3.mjs never passes it. */
export async function runLoginResidue(L, { id = 'w1', log = console.error, deps = DEPS } = {}) {
  const startedAt = new Date().toISOString(); const W = L.worker(id)
  const prov = deps.readProvisioned(W)
  const finish = (verdict, { reason = null, problems = [], evidence = {} } = {}) => {
    const c = deps.candidateIdentity()
    const doc = { schema: LOGIN_RESIDUE_SCHEMA, survey_version: SURVEY_VERSION, started_at: startedAt, finished_at: new Date().toISOString(), verdict, reason, problems, evidence,
      identity: { git_head: c?.git_head ?? null, closure_digest: c?.closure?.digest ?? null, golden_sha256: prov?.golden_sha256 ?? null, claude_version: prov?.claude_version ?? null, accel: prov?.accel ?? null },
      caveats: ['AI-run automated test, not an external security audit', 'guest-reported facts from a fresh overlay of the sealed golden image before any task code ran; host-verified: the login disk hash, the QEMU home drive, the golden image',
        'no network path and no request: the CLI accepts the kept login; whether the provider does is shown by probe-subscription', 'installed packages and the pinned Claude binary (/usr, /opt) are not scanned',
        'a credential that is compressed or encoded (base64, .gz, a compressed journal entry) is not found', 'private keys under /var/lib/cloud and the SSH host keys are accepted when only root can read them; the worker has no exception',
        'the values of the kept .claude.json keys and extra fields inside claudeAiOauth survive the discard by design; so may inode flags and timestamps of the home folder, and deleted data in free blocks that only root can read'] }
    mkdirSync(path.join(L.evidence, 'runs'), { recursive: true })
    writeExclusive(path.join(L.evidence, 'runs'), `login-residue-${startedAt.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}`, `${JSON.stringify(doc, null, 2)}\n`)
    atomicWriteJson(path.join(L.evidence, 'login-residue.json'), doc)
    log(`login residue check: ${verdict}${reason ? ` (${reason})` : ''}${problems.length ? ` (${problems.join(', ')})` : ''}`)
    return doc
  }
  if (!prov) return finish('NOT_RUN', { reason: 'WORKER.NOT_PROVISIONED' })
  const lock = acquireLock(W.residueLock, { execution_id: 'login-residue', acquired_at: startedAt }, { isHolderAlive: (h) => (Number.isInteger(h.pid) ? isPidAlive(h.pid) : null), strict: true })
  if (!lock.ok) return finish('NOT_RUN', { reason: `LOGIN_RESIDUE.ANOTHER_RUN:${lock.code}` })
  try { return await checkOnCopy(L, W, { id, log, deps, prov, finish }) } finally { releaseLock(W.residueLock, { nonce: lock.nonce }) }
}

async function checkOnCopy(L, W, { id, log, deps, prov, finish }) {
  const copy = W.authCopy
  if (!existsSync(W.auth)) return finish('NOT_RUN', { reason: 'LOGIN_RESIDUE.NO_LOGIN_DISK' })
  // A layer over a disk that a running VM is writing to would be inconsistent: only a verifiably stopped worker is accepted.
  const rec0 = deps.readVmRecord(W); const lv = rec0 && rec0.state !== 'exited' ? deps.liveness(rec0) : null
  if ((!rec0 && existsSync(W.record)) || (lv && (lv.qemu !== false || lv.supervisor !== false))) return finish('NOT_RUN', { reason: 'WORKER.RUNNING_OR_UNKNOWN: run dh3 stop first' })
  if (await deps.streamSha256(W.golden) !== prov.golden_sha256) return finish('NOT_RUN', { reason: 'WORKER.GOLDEN_CHANGED_SINCE_PROVISIONING' })

  const removeCopy = async () => {
    for (let i = 0; i < 10; i += 1) { try { rmSync(copy, { force: true }) } catch { /* Windows may hold it for a moment after QEMU exits */ } if (!existsSync(copy)) return true; await new Promise((r) => setTimeout(r, deps.pauseMs)) }
    return false
  }
  if (!await removeCopy()) return finish('NOT_RUN', { reason: `LOGIN_RESIDUE.OLD_COPY_IN_USE: delete ${path.basename(copy)} in the worker folder` })
  const before = await deps.streamSha256(W.auth); const salt = randomBytes(32).toString('hex')
  const facts = {}; let cfg = null; let stopped = null; let notRun = null; let aborted = null
  const survey = (who, name) => {
    const r = deps.sshExec(W, cfg, `${who} python3 -I -`, { input: surveyScript(salt), timeoutMs: 900000 }); const s = parseSurvey(r.out)
    // Only the exception's class name is reported: its message could quote file content.
    if (!s) throw new Error(`LOGIN_RESIDUE.SURVEY_FAILED:${name}:${/^([A-Za-z]{1,40}(?:Error|Exception|TooLarge))\b/m.exec(r.err ?? '')?.[1] ?? `exit ${r.code}`}`)
    return s
  }
  const authOk = () => { let j = null; try { j = JSON.parse(deps.sshExec(W, cfg, AUTH_STATUS, { timeoutMs: 180000 }).out) } catch { /* not JSON */ } return normalizeAuthStatus(j, { now: Date.now() }).verified === true }
  const boot = async (waitMs) => {
    const a = await deps.admitWithin(L, prov, waitMs, log)
    if (a.decision !== 'admit') return admissionRefusalReason(a.reason_codes)
    ;({ cfg } = await deps.startTaskWorker(L, { id, ramMb: Math.min(a.vm_ram_mb, RAM_MB), accel: prov.accel, log, loginCopy: copy }))
    // Read back what QEMU was really started with, before anything is planted.
    facts.homeWasCopy = homeDriveOf(readFileSync(path.join(W.dir, 'qemu-cmdline.txt'), 'utf8')) === copy
    if (!facts.homeWasCopy) throw new Error('LOGIN_RESIDUE.HOME_NOT_THE_COPY')
    return null
  }
  try {
    deps.qemuImg(L, ['create', '-q', '-f', 'qcow2', '-b', W.auth, '-F', 'qcow2', copy])
    notRun = await boot(0)
    if (!notRun) {
      log('worker started on a copy of the login disk, without a network path')
      facts.authBefore = authOk() // first: the CLI may update its own state file, and the baseline must describe what the sanitizer will see
      facts.baseline = survey('sudo -n', 'baseline')
      if (!facts.baseline.login) notRun = 'LOGIN_RESIDUE.NO_LOGIN: run dh3 login first'
    }
    if (!notRun) {
      deps.sshExec(W, cfg, 'sudo install -d -o worker -g worker -m 0755 /work/task')
      if (!/^PLANTED$/m.test(deps.sshExec(W, cfg, `${AS_WORKER} python3 -I -`, { input: plantScript() }).out)) throw new Error('LOGIN_RESIDUE.PLANT_FAILED')
      facts.planted = survey(AS_WORKER, 'planted')
      stopped = await deps.stopVm(W, cfg, { log })
      // After a forced stop the plants may never have reached the disk, and "nothing left" would mean nothing.
      if (stopped.stopped !== true || stopped.method !== 'guest_poweroff') throw new Error(`LOGIN_RESIDUE.SHUTDOWN_NOT_CLEAN:${stopped.method}`)
      cfg = null
      const refused = await boot(600000); if (refused) throw new Error(refused)
      facts.after = survey('sudo -n', 'after'); facts.afterWorker = survey(AS_WORKER, 'after_worker'); facts.authAfter = authOk()
      facts.goldenReadOnly = (statSync(W.golden).mode & 0o222) === 0
    }
  } catch (e) { aborted = String(e.message).slice(0, 200) } finally {
    // Stop only the VM this check started (its marker), never one that somebody started meanwhile.
    const rec = deps.readVmRecord(W)
    if (cfg && rec && rec.marker === cfg.marker && deps.liveness(rec).qemu !== false) { try { await deps.stopVm(W, cfg, { log }) } catch { /* reported below as COPY_NOT_REMOVED */ } }
    facts.copyRemoved = await removeCopy()
    facts.loginDiskUnchanged = existsSync(W.auth) && await deps.streamSha256(W.auth) === before
  }
  const r = evalLoginResidue(facts)
  if (!notRun && !aborted) return finish(r.verdict, r)
  // Not completed: the verdict is never PASS, and a problem with the login disk or the copy is still reported.
  const own = r.problems.filter((x) => /LOGIN_DISK_CHANGED|COPY_NOT_REMOVED/.test(x))
  return finish(own.length ? 'FAIL' : notRun ? 'NOT_RUN' : 'INCOMPLETE', { reason: notRun ?? `ABORTED:${aborted}`, problems: own })
}
