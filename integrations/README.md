# Адаптеры к фреймворкам

EgressGate не требует фреймворка — это CLI и MCP-сервер. Но если агент уже собран на
LangChain, LangGraph или LlamaIndex, проще подключить готовый адаптер, чем обвязывать
каждый шаг вручную.

```
integrations/langchain/egressgate.js     JavaScript: LangChain, LangGraph, свой цикл
integrations/llamaindex/egressgate.py    Python: LlamaIndex, обычный код
```

Оба адаптера **без зависимостей**: вызывают наш CLI. Поэтому работают с любой версией
фреймворка и не тянут пакеты в прод.

## LangChain (JavaScript)

```js
const eg = require('./integrations/langchain/egressgate');
const { Tool } = require('langchain/tools');

// 1. инструменты для агента
const tools = eg.asTools().map((spec) => new Tool(spec));

// 2. или проверка результата после цепочки
const handler = new eg.Callback({ task: 'смета для клиента' });
const result = await chain.invoke(input, { callbacks: [handler] });

if (!handler.canRelease()) {
  throw new Error('не выпускаем: ' + JSON.stringify(handler.blocked));
}
```

## LlamaIndex (Python)

```python
from llama_index.core.tools import FunctionTool
from integrations.llamaindex.egressgate import as_llamaindex_tools, certify_file_and_gate

tools = [FunctionTool.from_defaults(**spec) for spec in as_llamaindex_tools()]

ok, detail = certify_file_and_gate("out/estimate.xlsx", task="смета для клиента")
if not ok:
    raise RuntimeError("не выпускаем: " + detail)
```

## Что даёт адаптер

```
certify(file)   проверка и подписанный сертификат (хеш, срок, проверки)
gate(id)        выпуск или отказ с причиной
seal(file, to)  конверт под получателя
```

Главное: **отказ — это нормальный результат**, а не исключение. Агент получает причину
(«нет сертификата», «файл изменился», «подпись не сходится») и передаёт её человеку.

## Чего адаптеры не делают

Они не устанавливают фреймворк и не проверялись против конкретных версий LangChain и
LlamaIndex — только против собственного CLI. Если у тебя другая версия и форма вызова
отличается, правь адаптер: он на сотню строк и без магии.
