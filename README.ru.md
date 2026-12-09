# EgressGate

[![test](https://github.com/keinbk/egressgate/actions/workflows/test.yml/badge.svg)](https://github.com/keinbk/egressgate/actions/workflows/test.yml)
[![version](https://img.shields.io/github/v/release/keinbk/egressgate?include_prereleases)](https://github.com/keinbk/egressgate/releases)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Подписанный сертификат на каждый артефакт, который агент отдаёт наружу.** EgressGate решает,
можно ли результату покинуть агента, и оставляет доказательство решения. Это не обёртка над
моделью и не роутер запросов.

```
      вход                маршрут              работа               выпуск
 ┌──────────────┐   ┌──────────────┐   ┌──────────────┐   ┌────────────────────┐
 │ TCP/UDP/ICMP │ → │ навык/адрес  │ → │ модель по    │ → │ сертификат → выпуск│
 │ классификация│   │ + правила    │   │ состоянию    │   │ хеш, срок, подпись │
 └──────────────┘   └──────────────┘   └──────────────┘   └────────────────────┘
```

Отказ всегда с причиной: нет сертификата (код 4), просрочен или файл изменён (5),
подпись не сходится (6), нужно подтверждение владельца (7), нет связи с сервисом (9),
смета без подписи сметчика (10).

Требуется Node.js 18 или новее, зависимостей нет.

## Быстрый старт

```bash
node tools/keys.js init                       # ключ системы (в git не попадает)
node tools/firewall.js open "смета для клиента"
node tools/firewall.js certify f1 estimate.xlsx
node tools/firewall.js send f1                # без сертификата не выйдет
node tools/walkthrough.js                     # сквозной путь на реальном файле
```

## MCP: шлюз как инструмент агента

```json
{
  "mcpServers": {
    "egressgate": { "command": "node", "args": ["/путь/к/egressgate/tools/mcp.js"] }
  }
}
```

```
certify  файл, задача?    → подписанный сертификат: хеш, проверки, срок
gate     id               → выпуск или отказ с причиной
seal     файл, кому       → конверт, который прочитает только получатель
identity id               → права, срок, отзыв
```

## Адаптеры к фреймворкам

```js
// LangChain / LangGraph, без зависимостей
const eg = require('./integrations/langchain/egressgate');
const tools = eg.asTools().map((spec) => new Tool(spec));
const handler = new eg.Callback({ task: 'смета для клиента' });
```

```python
# LlamaIndex
from integrations.llamaindex.egressgate import as_llamaindex_tools, certify_file_and_gate
tools = [FunctionTool.from_defaults(**spec) for spec in as_llamaindex_tools()]
ok, detail = certify_file_and_gate("out/estimate.xlsx", task="смета для клиента")
```

Отказ — нормальный результат, а не исключение: агент получает причину и передаёт человеку.

## Роли и аренда

Права живут в роли, а не в человеке. Участник — это аренда: истекает и продлевается
с перечитыванием роли.

```bash
node tools/roles.js add engineer --rights "acts:read,files,sandbox" --note "инженер"
node tools/identity.js issue "Анна" --role engineer --days 3
node tools/identity.js show <id>          # роль, действующие права, возраст аренды
node tools/identity.js renew <id> --days 3
node tools/identity.js rotate <id>        # новые ключи, старые перестают подписывать
```

```
права из роли     сменилась роль — сменились права (видно сразу, применяются при продлении)
продление         только если роль жива и несёт права
ротация           новая пара ed25519 + x25519; отозванному недоступна
```

## Подключение сотрудника без передачи ключа

```bash
# у сотрудника
node tools/setup_employee.js                 # ключи и код (публичные ключи, base64)

# у владельца
node tools/identity.js register "<код>" --name "Анна" --role engineer --days 3

# снова у сотрудника
node tools/setup_employee.js <id> --url http://192.168.77.10:8099
node tools/setup_employee.js --check         # id, сервис, режим, остаток аренды
```

Приватный ключ никогда не покидает машину сотрудника.

## Сервис управления: аренда по сети

```bash
node tools/control_server.js --host 0.0.0.0 --port 8099   # на машине владельца
echo '{"url":"http://192.168.77.10:8099"}' > data/control.json
node tools/control.js status                             # online | local-only | standalone
node tools/control.js lease <id>
```

```
GET  /api/health    жив ли, сколько участников
GET  /api/nonce     строка для подписи (2 минуты)
POST /api/lease     аренда 72 ч по подписи, права из роли
GET  /api/rules     подписанный набор правил со сроком
POST /api/presence  отметка рабочего времени (start/stop)
POST /api/relay     сообщение владельцу
```

### Шифрование канала

В локальной сети HTTP достаточно; для офисной сети включите HTTPS одной командой:

```bash
node tools/tls.js gen --host 192.168.77.10     # самоподписанный сертификат
node tools/control_server.js --host 0.0.0.0 --port 8099 --https
```

Клиент рядом с сервисом доверяет именно этому сертификату (`data/tls.crt`), а не отключает
проверку целиком. Сертификата нет — клиент не поверит чужому и уйдёт в локальный режим.

### Локальный режим — сознательный выбор

```
standalone   сервис не настроен: одна машина, всё как раньше
online       аренда, правила и выпуск работают
local-only   сервис настроен, но связи нет: со своими файлами работать можно,
             наружу ничего не выпускается (код 9)
```

Не выпустить дешевле, чем выпустить без проверки.

## Подпись смет и учёт времени

```bash
node tools/sign.js sign out/estimate.xlsx --as <id>   # нужно право sign:estimates
node tools/sign.js verify out/estimate.xlsx
node tools/control.js presence start
node tools/control.js presence stop
node tools/start_agent.js -- dsh                      # отметки ставятся сами
```

Подпись покрывает хеш файла, автора, роль и время. Подменили файл — подпись недействительна,
шлюз не выпустит. Учёт времени — только для права `track:time`.

## Подтверждения опасных действий

```bash
node tools/firewall.js acl "rm -rf out/tmp"          # код 7: спроси владельца
node tools/firewall.js approve "rm -rf out/tmp" --comment "чищу сборочную папку"
node tools/firewall.js acl "rm -rf out/tmp"          # код 0: разрешено, один раз, 15 минут
```

```
точное совпадение   подтверждение не расширяется на более широкую команду
одноразово          после использования помечается used
маска               только если подтверждённая команда явно кончается на *
срок                15 минут, дальше ответ устарел
```

## Проверки

```bash
npm test     # 151 проверка в пятнадцати наборах
```

```
smoke ports registry signing identity seal mcp security
integrations approvals roles control setup sign launch
```

`security` и `approvals` — негативные: они должны ломать попытки обойти систему.

## Эксплуатация

Ключи, резервные копии, ротация, приём и увольнение, действия при инциденте:
[docs/OPERATIONS.md](docs/OPERATIONS.md). Известные ограничения и случаи —
[SECURITY.md](SECURITY.md).

## Стабильность

Форматы данных заморожены как **v1**: [docs/FORMATS.md](docs/FORMATS.md). Поля можно
добавлять; убрать поле или поменять его тип и смысл — это ломающее изменение и требует v2.
`tests/formats.js` падает, если формат поехал.

До 1.0 интерфейс командной строки ещё может меняться. Для внедрения
дождитесь 1.0 или заморозьте формат у себя. Обратная совместимость чтения старых
конвертов и сертификатов сохраняется, но не гарантируется до 1.0.

## Чего здесь нет

```
фильтрация промптов     это делают другие инструменты
вызов модели            EgressGate решает, что выйдет, а не что спросят
шифрование канала       сервис по HTTP; для офисной сети ставьте HTTPS
```
