const r = require("../tools/router.js");
const rows = r.loadRoutes();
console.log("маршрутов:", rows.length, "· свои:", rows.filter(x => x.fromFile).length);
for (const x of rows) console.log(" ", x.id, x.pattern.length, JSON.stringify(x.pattern), "fromFile:", x.fromFile);
const d = r.decide("пробная задача");
console.log("решение:", d.id, d.skill, d.matched);