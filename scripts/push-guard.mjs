// push-guard.mjs: blocks a push that would publish anything private. Run by .githooks/pre-push.
// Test without pushing: node scripts/push-guard.mjs --range <from>..<to>
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"

const NOREPLY = /^\d+\+stilldraining@users\.noreply\.github\.com$/ // the only identity allowed in pushed commits
const MAX_MB = 25

const git = (...a) => execFileSync("git", a, { maxBuffer: 1 << 30 }).toString()
const ZERO = /^0+$/
function commitsToCheck() {
  const i = process.argv.indexOf("--range")
  if (i > 0) return git("rev-list", process.argv[i + 1]).split("\n").filter(Boolean)
  const remote = process.argv[2] ?? "origin", shas = new Set()
  for (const line of readFileSync(0, "utf8").trim().split("\n").filter(Boolean)) {
    const [, localSha, , remoteSha] = line.split(" ")
    if (ZERO.test(localSha)) continue
    const range = ZERO.test(remoteSha) ? [localSha, "--not", `--remotes=${remote}`] : [localSha, `^${remoteSha}`]
    for (const c of git("rev-list", ...range).split("\n").filter(Boolean)) shas.add(c)
  }
  return [...shas]
}
const PATH_RULES = [
  [/\.ppn$/i, "a Picovoice wake word file (tied to its owner's account)"],
  [/(^|\/)HANDOVER\.md$/i, "private working notes"],
  [/\.(mp4|mov|webm|mkv|avi)$/i, "a recording"],
  [/\.(glb|gltf|splat|spz|ksplat|ply)$/i, "a downloaded 3D model or splat"],
  [/(^|\/)\.env(\.|$)/i, "an .env file", (p) => !/(^|\/)\.env\.example$/i.test(p)],
  [/\.(pem|key|p12|pfx|keystore)$/i, "a key or certificate file"],
  [/(^|\/)id_(rsa|ed25519|ecdsa)/i, "an SSH key"],
  [/(credentials?|secrets?|service-account)[^/]*\.json$/i, "a credentials file"],
  [/(^|\/)\.claude\/settings(\.local)?\.json$/i, "local Claude settings"],
  [/(^|\/)\.(npmrc|netrc)$/i, "a login config file"],
]
const SECRET_RULES = [
  ["an AWS key", /\bAKIA[0-9A-Z]{16}\b/],
  ["a GitHub token", /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/],
  ["an Anthropic key", /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ["an OpenAI-style key", /\bsk-(proj-|svcacct-)?[A-Za-z0-9_-]{32,}/],
  ["a Discord bot token", /\b[MNO][A-Za-z0-9_-]{23,}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}/],
  ["a Supabase secret key", /\bsb_secret_[A-Za-z0-9_-]{16,}/],
  ["a Supabase project address", /project_ref=[a-z]{20}\b|https:\/\/[a-z]{20}\.supabase\.co/],
  ["a Tavily key", /\btvly-[A-Za-z0-9_-]{20,}/],
  ["a Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["a Slack or Discord webhook", /hooks\.slack\.com\/services\/|discord(app)?\.com\/api\/webhooks\//i],
  ["a Google API key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["a Stripe key", /\b(sk|rk)_(live|test)_[A-Za-z0-9]{16,}\b/],
  ["a Notion token", /\b(secret_|ntn_)[A-Za-z0-9]{40,}\b/],
  ["a private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["a JWT", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ["a database URL with a password", /\b(postgres(ql)?|mysql|mongodb(\+srv)?|redis|amqp):\/\/[^\s:@/]+:[^\s@/]+@/i],
  ["a password or key assignment", /\b(pass(word|wd)?|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)\b\s*[:=]\s*["'][^"'\s]{12,}["']/i],
  ["an X bearer token", /AAAAAAAAAAAAAAAAAAAAA[A-Za-z0-9%]*%[A-Za-z0-9%]{20,}/],
]
const pf = path.join(git("rev-parse", "--git-common-dir").trim(), "push-guard-private.txt")
const PRIVATE = existsSync(pf) ? readFileSync(pf, "utf8").split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith("#")) : []

const problems = [], commits = commitsToCheck(), blobs = new Map()
for (const c of commits) {
  const [ae, ce, subject] = git("log", "-1", "--format=%ae%x00%ce%x00%s", c).split("\0")
  if (!NOREPLY.test(ae) || !NOREPLY.test(ce)) problems.push(`${c.slice(0, 7)} "${subject.trim()}": author/committer isn't the no-reply address`)
  const msg = git("log", "-1", "--format=%B", c).toLowerCase()
  if (PRIVATE.some((s) => msg.includes(s.toLowerCase()))) problems.push(`${c.slice(0, 7)}: its message contains a private string`)
  for (const rec of git("diff-tree", "-r", "--root", "--no-commit-id", "--diff-filter=AMCR", "-z", c).split("\0:").filter(Boolean)) {
    const [meta, p] = rec.replace(/^:/, "").split("\0"), blob = meta.split(" ")[3]
    if (blob && p) blobs.set(blob, p)
  }
}
for (const [blob, p] of blobs) {
  for (const [re, why, extra] of PATH_RULES) if (re.test(p) && (!extra || extra(p))) problems.push(`${p}: ${why}`)
  const size = Number(git("cat-file", "-s", blob).trim())
  if (size > MAX_MB * 1048576) problems.push(`${p}: over ${MAX_MB} MB`)
  if (size > 5 * 1048576) continue
  const body = spawnSync("git", ["cat-file", "blob", blob], { maxBuffer: 1 << 30 }).stdout
  if (body.includes(0)) continue
  const text = body.toString("utf8"), lower = text.toLowerCase()
  for (const [why, re] of SECRET_RULES) { const m = text.match(re); if (m) problems.push(`${p}: looks like ${why} ("${m[0].slice(0, 12)}…")`) }
  if (PRIVATE.some((s) => lower.includes(s.toLowerCase()))) problems.push(`${p}: contains a private string`)
}
if (problems.length) {
  console.error(`\npush guard: BLOCKED (${commits.length} commit(s) checked; nothing was pushed)\n`)
  for (const x of [...new Set(problems)]) console.error("  - " + x)
  console.error("\nRemove these from the commits, or fix a wrong rule in scripts/push-guard.mjs, then push again.\n")
  process.exit(1)
}
console.error(`push guard: ok (${commits.length} commit(s), ${blobs.size} file version(s) checked)`)
