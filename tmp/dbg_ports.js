const { execFileSync } = require("child_process");
const path = require("path");
const ROOT = path.join(__dirname, "..");
const run = (args) => { try { return String(execFileSync(process.execPath, args, { cwd: ROOT, encoding: "utf8" })); } catch (e) { return String(e.stdout || "") + String(e.stderr || ""); } };
const handler = "node -e \"console.log('handler работал', process.env.PORT_NAME)\"";
console.log(run(["tools/ports.js", "add", "test:run", "--handler", "echo", "--run", handler, "--note", "проверка"]).trim());
console.log(run(["tools/ports.js", "dispatch", "test:run", "--text", "проверка запуска обработчика"]).trim());
console.log(run(["tools/ports.js", "dispatch", "test:run", "--text", "без запуска", "--dry"]).trim());
console.log(run(["tools/ports.js", "remove", "test:run"]).trim());