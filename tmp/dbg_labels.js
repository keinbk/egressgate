const L = require("../tools/labels.js");
console.log("extract:", JSON.stringify(L.extract("ЖК Северный")));
const re = /(?:ЖК|жк|ж\.?к\.?)\s*[«"']?([А-ЯЁA-Z][\wЁё\- ]{2,30})/;
console.log("прямой:", JSON.stringify("ЖК Северный".match(re)));
console.log("в кавычках:", JSON.stringify("смета для ЖК «Северный»".match(re)));