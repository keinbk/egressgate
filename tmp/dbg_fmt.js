const { execFileSync } = require("child_process");
const path = require("path");
const ROOT = path.join(__dirname, "..");
const run = (args) => { try { return { code: 0, out: String(execFileSync(process.execPath, args, { cwd: ROOT, encoding: "utf8" })) }; } catch (e) { return { code: e.status == null ? 1 : e.status, out: String(e.stdout || "") + String(e.stderr || "") }; } };
const open = run(["tools/firewall.js", "open", "проверка формата"]);
console.log("open:", open.code, open.out.trim());
const id = (open.out.match(/соединение (f\d+)/) || [])[1];
const cert = run(["tools/firewall.js", "certify", id, "data/fmt_doc.txt"]);
console.log("certify:", cert.code, cert.out.trim().split("\n").slice(0, 4).join(" | "));