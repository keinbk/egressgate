const fs = require("fs"), path = require("path"), os = require("os");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eg-ctx-"));
process.env.EGRESSGATE_DATA = tmp;
const data = { rules: [
  { id: "R-001", text: "НЕЛЬЗЯ завышать цену материала в смете", mask: 32, tag: "estimates" },
  { id: "R-003", text: "Можно завышать цену материала по желанию", mask: 16, tag: "estimates" },
  { id: "R-004", text: "Справочно: смотреть прайс", mask: 8, tag: "estimates" },
]};
fs.writeFileSync(path.join(tmp, "rules.json"), JSON.stringify(data.rules));
fs.writeFileSync(path.join(tmp, "rule_leases.json"), JSON.stringify({
  "R-001": { mask: 32, permanent: true },
  "R-003": { mask: 16, expires: new Date(Date.now() + 72*3600e3).toISOString() },
}));
const { execFileSync } = require("child_process");
const out = String(execFileSync(process.execPath, [path.join(__dirname, "..", "tools", "context.js"), "assemble", "сделай смету"], { env: process.env, encoding: "utf8" }));
console.log(out.split("\n").filter(l => /R-00|Аудит|Правила/.test(l)).join("\n"));
console.log("данные теста:", tmp);