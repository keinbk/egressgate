# SDK узла на JavaScript

Тонкая обёртка над CLI EgressGate на Node 18+, без зависимостей. Те же модули, что в
Python-SDK: `Node`, `Box`, `Gate`, `Result`, `Refused`, плюс `canonText` — порядок
подписи. Криптографию SDK не дублирует: подпись делает один инструмент (`receipt.js`,
`passport.js`), поэтому байты подписи одинаковы на Node и Python по построению — тест
сверяет это напрямую с `tools/lib/canon.js` и с Python.

```
node sdk/js/test_node.js      проверка SDK (18 проверок, хаб не нужен)
```

## Как выглядит узел

```js
const { Node, Box, Result, Refused } = require('./egressgate_node');

const node = new Node('prices-1');
const work = node.assigned('T1');            // поколение аренды и срок; чужая аренда — отказ

const box = new Box('buyer', { worker: node.id });
const taken = box.take();                     // файл из ящика + sha256 из манифеста

const result = new Result(node.id, 'price_lookup', { task: 'T1', gen: work.gen });
result.attachInput(taken.path).set('positions', []).miss('Шкаф', 'в прайсе нет — не выдумываю');
box.done(taken.id, { to: 'est', name: 'result.json', result: result.write('out.json') });

// квитанция: что сделали, по какой аренде, с какими файлами
const rec = node.receipt({ work: 'price_lookup', input: taken.path, output: 'out.json',
                           lease: 'T1', gen: work.gen });
node.verifyReceipt('receipt.json', { input: taken.path, output: 'out.json' });

// аренду НЕ закрываем: происхождение доказывается живой арендой,
// закрывает её релиз после выпуска (node.close('T1', work.gen))
```

## Что внутри

```
Node      identity: register, heartbeat, workers, assigned, claim, close
          квитанция: receipt, verifyReceipt
          паспорт:   passport, verifyPassport
Box       файлы: take, put, done, fail
Gate      сторона релиза: open, certify, send, certificate, pending
Result    конверт v1: node_contract, ok, kind, node, task, gen, input, missing
Refused   отказ с кодом проекта (2…10) и полным выводом инструмента
canonText порядок подписи: дроби и null запрещены, ключи латиницей
```

## Ошибки — это коды

```js
try {
  node.assigned('T1');
} catch (e) {
  if (e instanceof Refused) console.log(e.code, e.reason);  // 3 задача не в аренде
}
```

Коды те же, что в контракте и Python-SDK: 2 нет задачи или файла, 3 происхождение,
4 нет сертификата, 5 просрочен, 6 подпись, 7 подтверждение, 8 запрещено, 9 локальный
режим, 10 подпись сметчика.

## Чего SDK не делает

```
не подписывает сертификаты и сметы   подпись — у владельца ключа, не у узла
не регистрирует узел сам             capabilities заявляет владелец (dispatch worker add)
не ищет задачи                       обнаружения в контракте пока нет
не копирует криптографию             подпись и порядок подписи — один инструмент на проект
```

Контракт узла — [docs/NODE-CONTRACT.md](../../docs/NODE-CONTRACT.md), квитанция —
[docs/RECEIPT.md](../../docs/RECEIPT.md), паспорт — [docs/PASSPORT.md](../../docs/PASSPORT.md).
Питоновский вариант — [sdk/python](../python/README.md).
