# Инструменты и проверки проекта

Короткий справочник: что за файл и зачем. Полные описания — в README и docs/.
Здесь перечислены и те инструменты, которые раньше в документации не значились.

## Обмен файлами и цех

```
share.js           общий шлюз обмена: ящики inbox/work/done, манифест,
                   атомарная укладка, взял-обработал-вернул
worker.js          работник цеха: берёт файл из ящика, разбирает, кладёт результат
                   (result-<акт>.json) или маркер отказа (failed-<акт>.json)
run_act.js         один заход: акт → смета + внутренняя + КП → ящик владельца
```

## Разбор документов

```
act_parse.js       акт → позиции: PDF (текстовый слой), docx (таблица), скан (OCR)
docx_act.py        docx-акт: таблица дефектов и выводы «что требуется»
docx_act_pdf.py    docx → PDF с текстовым слоем (для прогона через шару)
pdf_act.py         собрать образец PDF-акта и достать текст из PDF
ocr_act.py         скан → текст и строки таблицы по координатам (tesseract rus+eng)
```

## Проверки шлюза (tools/checks)

Запускаются шлюзом до выпуска: tools/checks/smeta_check.js, tools/checks/smeta_act_check.js, tools/checks/kp_check.js.

```
smeta_check.js       смета: суммы, себестоимость, договор ×1,4, фото
smeta_act_check.js   позиции сметы сверяются с актом (строки не из акта помечены)
kp_check.js          КП: никаких наших цифр (себестоимость, скидка, маржа)
```

## Маршрутизация

```
router.js          единственное место, где считается маршрут (data/routes.json или встроенные)
route.js           печать решения и правка таблицы маршрутов
route_gaps.js      журнал пробелов: тема без маршрута не теряется, report краснеет на 7 днях
```

## Выпуск и порядок

```
release_check.js   сходится ли версия в package.json, CHANGELOG, теге и README
gh_release.js      релиз на GitHub с текстом из CHANGELOG
docs_check.js      документация: индекс, ссылки, шапки
leak_check.js      личные данные и внутренние адреса (список — в data/, не в git)
```

## Наборы проверок (tests/)

```
tests/smoke.js tests/ports.js tests/registry.js tests/signing.js tests/identity.js tests/seal.js tests/mcp.js tests/security.js
tests/router.js tests/route_hygiene.js tests/route_gaps.js tests/firewall.js tests/policy.js tests/context.js tests/anycast_queue.js
tests/share.js tests/worker.js tests/scenario.js tests/docx_act.js tests/sandbox.js tests/sign.js tests/guarantees.js
tests/approvals.js tests/execute.js tests/launch.js tests/setup.js tests/addressing.js tests/integrations.js
tests/fuzz.js tests/privacy.js tests/memory.js tests/leases.js tests/tasks.js tests/dispatch.js tests/control.js
tests/task_lease.js tests/task_lease_race.js tests/node_provenance.js tests/mode_b.js tests/rule_leases.js
tests/profiles.js tests/rules.js tests/journal.js tests/arp.js tests/server.js tests/mcp_flow.js
```

`npm test` запускает их все подряд; каждый набор печатает «прошло: N из N» и
падает при первом провале.
