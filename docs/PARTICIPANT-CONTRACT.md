# Контракт участника сети

Участник — это не только агент. Это **agent**, **service** или **human**, у которого есть
единый паспорт и общий поток работы. Это формализация того, что уже описано в
[NODE-CONTRACT.md](NODE-CONTRACT.md), но с явными полями для внешних исполнителей.

```
node tools/participant.js validate <файл>
node tools/participant.js example [agent|service|human]
node tools/participant.js fields
```

## Поля

| Поле | Назначение |
|---|---|
| `identity` | кто это: `id`, вид, ключ |
| `type` | `agent` / `service` / `human` |
| `capabilities` | что умеет (непустой список) |
| `profile` | по каким правилам работает |
| `endpoint` | как с ним взаимодействовать |
| `trust` | `verified` / `unverified` |
| `rights` | что разрешено |
| `availability` | доступность (режим, окно, heartbeat) |
| `provenance` | откуда пришёл и кем подтверждён |
| `flow` | `request → accept → lease → execute → result → receipt` |

Паспорт требует `schema: "egress.participant/1"` и полный `flow`. Валидатор —
`tools/participant.js`, тест — `tests/participant.js`.

## Связь с существующими механизмами

- личность и права — `identity.js`, `roles.js`, `approvals.js`;
- паспорт узла и подпись — `passport.js`;
- аренда задачи — `task_lease.js`;
- результат и квитанция — `share.js`, `receipt.js`, `inventory.js`;
- выпуск — `firewall.js` + `delivery.js`.

Контракт не заменяет эти механизмы. Он даёт **единый словарь** для нового внешнего
исполнителя: Python-сервиса, API поставщика, базы цен, человека-согласующего.
Адаптер участника получает задачу, принимает/отклоняет её, берёт аренду, исполняет,
возвращает результат и квитанцию — без переделки ядра.
