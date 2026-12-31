# Архив правил

Архив — часть EgressGate: запись о том, что правило снято с активной аренды.
Это **не удаление** и не второй реестр правил. Источник правил остаётся
`data/rules.json`, статус аренды — `data/rule_leases.json`.

```
node tools/rule_archive.js archive                 снять в архив истёкшие/отозванные
node tools/rule_archive.js list [--tag тема]       что лежит в архиве
node tools/rule_archive.js show <id>               одна запись
node tools/rule_archive.js revive <id> [--by ...]  новая аренда по записи
```

## Что попадает в архив

- правило с истёкшей арендой (`lease.expires < now`);
- правило, отозванное владельцем (`ОТМЕНЕНО`/`CANCELLED` или `lease.cancelled`);
- бессрочные `/32` и правила с живой арендой не снимаются.

`node tools/rule_leases.js auto` сам снимает истёкшее и отозванное в архив перед
продлением живых; ручной `rule_archive.js archive` делает то же самое. Мёртвая
аренда после этого не продлевается — подъём только явный, через `revive`.

Правило после архивации остаётся в `rules.json`. Активный контекст истёкшие
и отозванные правила и так не берёт, поэтому архив — это индекс и история,
а не ещё одна точка правды.

## Запись

`data/archive.json`:

```
{ "version": 1,
  "entries": { "A-0001": {
    "kind": "rule", "rule_id": "R-001",
    "text": "...", "mask": 16, "tag": "выпуск", "hash": "sha256",
    "reason": "expired", "revoked": false, "revivable": true,
    "status": "archived", "archived_at": "...",
    "lease": { "...старая аренда..." }
  } },
  "index": { "by_kind": {}, "by_tag": {}, "by_status": {}, "by_rule": {} } }
```

Старая аренда сохраняется в записи. После подъёма запись получает
`status: "revived"`, `revived_at`, `revived_by` и список `revivals`.

## Подъём

`revive` создаёт **новую** аренду: новый `issued`, `expires`, `lease_hours`,
`generation` и блок `revival` со ссылкой на запись архива и предыдущими сроками.
Старый срок не возвращается.

Не поднимаются:

- отозванное владельцем (`reason: "revoked"` / `revivable: false`);
- уже поднятая запись;
- правило с живой арендой;
- правило, текст которого изменился с момента архивации (нужен новый разбор);
- правило, которого больше нет в `rules.json`.

## Навыки

Навыки живут в том же `data/archive.json` (`kind: "skill"`), но у них есть
версия и совместимость. Источник — `data/skills.json` (`id`, `version`,
`description`, `compatible_with`), аренды — `data/skill_leases.json`.

```
node tools/skill_archive.js archive
node tools/skill_archive.js list [--skill имя] [--status archived|revived]
node tools/skill_archive.js show <id>
node tools/skill_archive.js revive <id> [--by ...]
```

Поднять навык можно, если текущая версия:

- та же, что в архиве (и описание не изменилось);
- или архивная версия перечислена в `compatible_with` текущей.

Иначе подъём отклоняется: это уже другой навык, а не продолжение старой аренды.
Новая аренда получает `version` и провенанс `revival.previous_version`.

## Граница

Архив — это история и индекс, а не источник истины. Он не удаляет правила и
навыки и не заменяет `rule_leases.js`/`skill_leases.js`; подъём всегда создаёт
новую аренду.
