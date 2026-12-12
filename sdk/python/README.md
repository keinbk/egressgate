# Python SDK узла

Тонкая обёртка над CLI EgressGate: протокол не спрятан, а приведён к одному виду.
Только стандартная библиотека, Python 3.8+.

```
python sdk/python/test_node.py      проверка SDK (10 проверок, хаб не нужен)
```

## Зачем

Узел — это ключ, возможности и контракт. SDK отвечает за три вещи, в которых легко
ошибиться руками: конверт результата, поколение аренды и код отказа вместо
«что-то пошло не так». Контракт целиком — [NODE-CONTRACT.md](../../docs/NODE-CONTRACT.md).

## Как выглядит узел

```python
import sys
sys.path.insert(0, 'sdk/python')
from egressgate_node import Box, Node, Refused, Result, utf8_stdout

utf8_stdout()                      # Windows: иначе cp1251 роняет вывод с «✓»

node = Node('py-prices-1', root='.')       # или без root: найдёт сам
work = node.assigned('T1')                 # {'gen': 1, 'owner': 'py-prices-1', ...}

box = Box('buyer', root='.', worker=node.id)
taken = box.take()                         # файл из ящика + sha256 в манифесте
if not taken:
    raise SystemExit('нет файла в ящике')

result = Result(node.id, 'price_lookup', task='T1', gen=work['gen'])
result.attach_input(taken['path'])         # sha256 входа посчитается сам
result.set('positions', [...])
result.miss('Шкаф уличный', 'в прайсе нет — цену не выдумываю')
box.done(taken['id'], to='est', name='result.json', result=result.write('out.json'))

# аренду НЕ закрываем: происхождение доказывается живой арендой,
# закрывает её релиз после выпуска
# node.close('T1', work['gen'])
```

## Что внутри

```
Node     identity: register, heartbeat, workers, assigned, claim, close
Box      файлы: take, put, done, fail
Gate     сторона релиза: open, certify, send, pending — узлу обычно не нужен
Result   конверт v1: node_contract, ok, kind, node, task, gen, input, missing
Refused  отказ с кодом проекта (2…10) и полным выводом инструмента
```

`Gate` включён для локальных сценариев и для тех, кто собирает свой узел-релиз.
В обычной сети выпускает не тот, кто произвёл: у узла нет ключа системы и права
объявить результат проверенным.

## Ошибки — это коды, а не исключения на всё

```python
try:
    node.assigned('T1')
except Refused as e:
    print(e.code, e.reason)      # 3 задача не в аренде / 3 задача у другого узла
```

Коды те же, что в контракте: 2 нет задачи или файла, 3 происхождение, 4 нет
сертификата, 5 просрочен, 6 подпись, 7 подтверждение, 8 запрещено, 9 локальный
режим, 10 подпись сметчика.

## Чего SDK не делает

```
не подписывает сертификаты и сметы   подпись — у владельца ключа, не у узла
не регистрирует узел сам             capabilities заявляет владелец (dispatch worker add)
не ищет задачи                       обнаружения в контракте пока нет
```

Живой пример целиком — [examples/node-python](../../examples/node-python/README.md):
прайс, арифметика, ни одной модели.
