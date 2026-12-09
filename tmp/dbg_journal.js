const { execFileSync } = require("child_process");
const fs = require("fs"), os = require("os"), path = require("path");
const ROOT = path.join(__dirname, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "eg-j-"));
fs.writeFileSync(path.join(TMP, "routes.json"), JSON.stringify([{ id: "est", pattern: "смет", skill: "estimate-flow", tag: "estimates", checks: [] }]));
fs.writeFileSync(path.join(TMP, "rules.json"), JSON.stringify([{ id: "R-1", text: "НЕЛЬЗЯ завышать цену", mask: 32, tag: "estimates" }]));
fs.writeFileSync(path.join(TMP, "rule_leases.json"), JSON.stringify({ "R-1": { mask: 32, permanent: true } }));
const run = (args) => { try { return String(execFileSync(process.execPath, args, { cwd: ROOT, env: { ...process.env, EGRESSGATE_DATA: TMP }, encoding: "utf8" })); } catch (e) { return String(e.stdout || "") + String(e.stderr || ""); } };
for (let i = 0; i < 3; i++) run(["tools/context.js", "assemble", "сделай смету " + i]);
console.log(run(["tools/snapshot_log.js", "verify"]).trim());
// подменяем снимок
const files = fs.readdirSync(path.join(TMP, "context")).filter(f => f.startsWith("ctx-"));
const victim = path.join(TMP, "context", files[0]);
const snap = JSON.parse(fs.readFileSync(victim, "utf8"));
snap.context_sha256 = "0".repeat(64);
fs.writeFileSync(victim, JSON.stringify(snap));
console.log(run(["tools/snapshot_log.js", "verify"]).trim());
fs.rmSync(TMP, { recursive: true, force: true });