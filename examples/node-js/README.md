# Узел на JavaScript

Тот же прайсовый узел, что на Python, но процесс на Node. Ни питона, ни модели —
только протокол и арифметика. Доказывает главное: **нода — это не язык и не агент**,
а процесс, который умеет контракт.

```
node examples/node-js/run_example.js    прогон целиком во временном каталоге (14 проверок)
```

## Что делает узел

```
1. Box.take          берёт запрос из ящика, сверяет sha256
2. прайс             ищет позиции по правилу «подстрока в названии»
3. правило цены      заказчику = розница × 1,1 (Р-230), наша закупка = розница − скидка
4. Result            конверт v1: позиции, missing с причиной, итоги
5. Node.receipt      квитанция egress.receipt/1 — до возврата файла, подписывает узел
6. Box.done          результат в ящик заказчика
7. аренда            НЕ закрывается: её закрывает релиз после выпуска
```

Код узла — `price_node.js`, около 200 строк, без зависимостей. SDK — `sdk/js`.
Пайплайн проверки и выпуска — `run_example.js`: без сертификата выпуска нет,
ручную проверку снимает только владелец подписью, в сертификате остаётся
производитель (`js-1`), аренда и поколение.

## Что проверяет прогон (14 проверок)

```
диспетчер отдал задачу узлу на JS          по операции price_lookup,js
цены по прайсу                             КСПВ 9,79 и гофра 26,38
заказчику — розница × 1,1                  10,77 и 29,02
наша закупка отдельно                      8,81 и 23,74
итог заказчику = розница × 1,1             2 279,53
чего нет в прайсе — не выдумано            «Гравицапа ГВ-3»
квитанция подписана и проверяется          egress.receipt/1
аренда жива до выпуска                     поколение 1
ручная проверка не закрыта                 сертификат не пройден
владелец снял проверку подписью            waive
сертификат пройден, производитель js-1      вердикт «пройдено»
выпуск после сертификата                   отметка в журнале
```

## Запуск руками

```
export EGRESSGATE_DATA=/tmp/hub EGRESSGATE_CERTS=/tmp/hub/certs SHARE_DIR=/tmp/hub/share
node tools/keys.js init
node tools/share.js init
node tools/dispatch.js worker add --id js-1 --profile buyer --capabilities price_lookup,js
node tools/task_lease.js add --task-id T1 --profile buyer --capabilities price_lookup,js \
     --text "найди цены у поставщиков"
node tools/dispatch.js dispatch T1
node examples/node-js/price_node.js --root . --worker js-1 --box buyer --reply est \
     --task T1 --gen 1 --out /tmp/hub/result.json
```

Питоновский вариант — [examples/node-python](../node-python/README.md),
контракт — [docs/NODE-CONTRACT.md](../../docs/NODE-CONTRACT.md).
