# Документация — это меню, а не том

Не нужно читать всё подряд. Каждый документ отвечает на один вопрос; выберите тот,
который сейчас болит. Если совсем нет времени — начните с [CONCEPT.md](CONCEPT.md)
и [DEMO.md](DEMO.md), потом загляните в [MODULES.md](MODULES.md).

Each document answers one question. Read in this order if you are new;
jump straight to the one you need if you are not.

| Document | Question it answers | Read time |
|---|---|---|
| [CONCEPT.md](CONCEPT.md) | What the project claims to be, which mechanism holds each word, which test proves it | ~5 min |
| [COMPANION.md](COMPANION.md) | Босс ↔ Компаньон: роли, разговор, границы доверия и доказательства | ~6 min |
| [index.md](index.md) | Landing page for the published docs site (GitHub Pages) | ~1 min |
| [TASK-LEASE.md](TASK-LEASE.md) | Task lease: one owner, owner-aware release, recovery, exactly-once limits | ~8 min |
| [NODE-CONTRACT.md](NODE-CONTRACT.md) | Node contract: identity, capabilities, lease, result, attestation — и чего он не даёт | ~10 min |
| [RECEIPT.md](RECEIPT.md) | Квитанция работы: наш формат, порядок подписи, чего в ней нет | ~6 min |
| [RELEASE.md](RELEASE.md) | Манифест релиза: версия, коммит, хеши, подпись; проверка офлайн | ~4 min |
| [INVENTORY.md](INVENTORY.md) | Опись результата: файлы с хешами, проверки, производитель; свой формат | ~5 min |
| [PASSPORT.md](PASSPORT.md) | Паспорт узла: что узел умеет, кто подписал, адрес /noda | ~5 min |
| [SANDBOX.md](SANDBOX.md) | Live two-agent sandbox: registration, profiles, task, release and refusals | ~10 min |
| [ROLE-PACKS.md](ROLE-PACKS.md) | What a role gets: baseline rules, knowledge, routes and checks per employee type | ~10 min |
| [MEMORY-ROUTING.md](MEMORY-ROUTING.md) | How rules, skills and knowledge get addresses, raw/mangle, context and token savings | ~20 min |
| [ARCHIVE.md](ARCHIVE.md) | Как правила и навыки уходят в архив и поднимаются новой арендой | ~4 min |
| [KOMPAS.md](KOMPAS.md) | Короткая сводка состояния проекта и памяти, тихий режим | ~2 min |
| [PARTICIPANT-CONTRACT.md](PARTICIPANT-CONTRACT.md) | Единый паспорт участника: agent / service / human и общий поток | ~3 min |
| [MODULES.md](MODULES.md) | Модули и границы: память, исполнение, управление, выпуск | ~3 min |
| [architecture.md](architecture.md) | What are the parts, and why is the gate built this way? | ~10 min |
| [CHANNELS.md](CHANNELS.md) | What leaves the machine, through which channel, with what proof? | ~15 min |
| [TOOLS.md](TOOLS.md) | Tools and checks: file exchange, document parsing, gate checks, test suites |
| [ЭКОНОМИКА.md](ЭКОНОМИКА.md) | Estimate economics: L, N, J=1,1, computed K, contract ×1,4 |
| [ROUTING.md](ROUTING.md) | Which destination wins: task classes, routing table, collisions | ~30 min |
| [FORMATS.md](FORMATS.md) | What exactly is written into journals and certificates (v1, frozen) | ~15 min |
| [OPERATIONS.md](OPERATIONS.md) | Day-to-day: start the service, rotate keys, read the logs | ~10 min |
| [DEMO.md](DEMO.md) | Fastest way to see the gate refuse and allow something | ~5 min |

Two entry points outside this folder:

- [README.md](../README.md) — the project in one page (English).
- [README.ru.md](../README.ru.md) — то же по-русски, для тех, кому так быстрее.
- [RELEASING.md](../RELEASING.md) — how a release is cut: version, changelog, tag, CI.
- [SECURITY.md](../SECURITY.md) — how to report a problem and what is in scope.

If a document contradicts the code, the code wins: open an issue and we will fix
the document. If a document contradicts another document, that is a bug in the
documentation — same rule.

## Keeping this index honest

`node tools/docs_check.js` проверяет: каждый документ из docs/ упомянут здесь,
ссылки живые, у инструментов есть шапка. Это же прогоняется в CI (`tests/docs_check.js`),
поэтому «документ забыли в индексе» не пройдёт незамеченным.
