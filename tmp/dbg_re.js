const WORD = "[А-Яа-яЁёA-Za-z0-9\\- ]";
const re = new RegExp("(?:ЖК|жк|ж\\.?к\\.?)\\s*[«\"']?([А-ЯЁA-Z]" + WORD + "{2,30})");
console.log("шаблон:", re.source);
console.log("тест:", JSON.stringify("смета для ЖК Северный по акту".match(re)));