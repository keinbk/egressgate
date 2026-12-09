# Форматы данных (v1)

Здесь зафиксировано, как выглядят ключи, удостоверения, сертификаты, аренды, конверты
и записи журналов. Правило простое:

```
v1 — текущие форматы. Поля можно ДОБАВЛЯТЬ, существующие нельзя убирать или менять смысл.
Ломающее изменение (убрали поле, поменяли тип, поменяли смысл) — это v2 и мажорный релиз.
Читатель обязан игнорировать незнакомые поля и не падать на них.
```

Это и есть «заморозка»: до 1.0 форматы v1 не меняются ломающим образом.

## Ключи

```
data/keys/private.pem    PKCS#8, PEM, Ed25519 — подписывает сертификаты. Только у владельца
data/keys/public.pem     SPKI, PEM, Ed25519 — проверка
data/identities/<id>.key приватный ключ подписи участника (PKCS#8, Ed25519)
data/identities/<id>.enc.key  приватный ключ шифрования участника (PKCS#8, X25519)
data/tls.key, tls.crt    ключ и сертификат сервиса управления (RSA 2048, самоподписанный)
```

Отпечаток ключа системы — первые 16 hex символов SHA-256 от SPKI DER.

## Удостоверение участника

`data/identities/<id>.json`

```json
{
  "id": "p1a2b3",
  "name": "Иванов Иван Иванович",
  "role": "inzhener-smetchik",
  "rights": ["estimates:read", "estimates:write", "acts:read", "mail:own"],
  "issued": "2026-12-09T06:30:00.000Z",
  "expires": "2027-03-09T06:30:00.000Z",
  "pubkey": "-----BEGIN PUBLIC KEY-----\n…",
  "enckey": "-----BEGIN PUBLIC KEY-----\n…",
  "revoked": false,
  "signature": "base64(Ed25519)"
}
```

Необязательные поля (добавляются, не ломая v1): `nickname`, `renewed`, `rotated`,
`revoked_at`, `webkey`, `dsh_home`, `workspace`, `via`.

Правила:

```
signature     считается по всем полям, КРОМЕ самого signature (ключи по алфавиту)
rights        действующие права определяются ролью, если роль существует
expires       обязателен; запись без срока недействительна
revoked: true отменяет всё остальное, включая ротацию
```

## Роль

`data/roles.json`

```json
{
  "inzhener-smetchik": {
    "rights": ["estimates:read", "estimates:write", "acts:read", "sign:estimates"],
    "note": "инженер-сметчик",
    "created": "2026-12-09T06:20:00.000Z",
    "updated": "2026-12-09T06:25:00.000Z"
  }
}
```

Допустимые права v1:

```
sandbox message files
acts:read acts:parse
estimates:read estimates:write sign:estimates
mail:own suppliers:read track:time
danger:approve admin
```

## Сертификат артефакта

`certs/<flow>.json`

```json
{
  "id": "f12",
  "task": "смета для клиента",
  "file": "data/estimate.xlsx",
  "hash": "sha256 hex (64 символа)",
  "date": "09.12.2026",
  "created": "2026-12-09T06:31:00.000Z",
  "ttl_hours": 24,
  "checks": [{"check": "файл существует", "pass": true, "note": "…"}],
  "verdict": "пройдено",
  "key_fingerprint": "7bee03e04cd52785",
  "signature": "base64(Ed25519)"
}
```

Правила:

```
verdict         только «пройдено» даёт право выпуска
hash            пересчитывается при выпуске: не совпал — отказ (код 5)
created+ttl     просрочен — отказ (код 5)
signature       не сходится — отказ (код 6)
```

## Аренда участника

`data/lease.json` (кэш ответа сервиса)

```json
{
  "id": "p1a2b3",
  "name": "Иванов Иван Иванович",
  "role": "inzhener-smetchik",
  "rights": ["estimates:read", "estimates:write"],
  "issued": "2026-12-09T06:40:00.000Z",
  "expires": "2026-12-12T06:40:00.000Z",
  "hours": 72,
  "signature": "base64(Ed25519 системы)"
}
```

Правила: подпись проверяется при получении; права берутся из подписанной аренды;
срок 72 часа задаётся сервисом.

## Пломба (конверт)

`<файл>.sealed` — двоичный: **одна строка JSON** (заголовок), `\n`, затем шифротекст+тег.

```
заголовок (UTF-8 JSON, без переводов строки внутри):
{
  "v": 2,
  "to": "p1a2b3",
  "to_name": "Иванов",
  "file": "estimate.xlsx",
  "size": 30802,
  "comp": "none" | "deflate",
  "eph": "-----BEGIN PUBLIC KEY-----\n… (X25519, одноразовый)",
  "salt": "base64(16 байт)",
  "iv": "base64(12 байт)",
  "sender": {"id": "p4c5d6", "name": "Петров", "pubkey": "-----BEGIN PUBLIC KEY-----\n…"},
  "created": "2026-12-09T06:50:00.000Z",
  "signature": "base64(Ed25519)",
  "system_signed": true   // только если подписал ключ системы
}
тело: AES-256-GCM(ключ = HKDF-SHA256(ECDH(eph_priv, to.enckey), salt, "egressgate-seal-v1"), iv)
      последние 16 байт — тег аутентификации
```

Правила:

```
v1 (старый формат)  файл целиком JSON с полем ct (base64) — читается до сих пор
v2 (текущий)        заголовок + двоичное тело, без накладных расходов base64
подпись             покрывает sha256(заголовок без signature) + тело
```

## Подпись сметы

`data/signatures/<sha256>.json`

```json
{
  "hash": "sha256 hex",
  "file": "Смета 269Ч.xlsx",
  "by": "p1a2b3",
  "name": "Иванов Иван Иванович",
  "role": "inzhener-smetchik",
  "at": "2026-12-09T06:55:00.000Z",
  "purpose": "estimates",
  "signature": "base64(Ed25519 участника)"
}
```

Правила: подписывает только носитель права `sign:estimates`; подпись покрывает поля
`hash, file, by, name, role, at, purpose`; изменился файл — хеш другой, подписи нет.

## Запись реестра

`data/registry.jsonl`, по одной строке JSON (append-only):

```json
{"at":"2026-12-09T07:00:00.000Z","file":"estimate.xlsx","path":"data/estimate.xlsx","hash":"sha256 hex","cert":"f12.json","meta":{"kind":"estimate"}}
```

Правила: `verify` пересчитывает хеш и проверяет подпись сертификата, на который ссылается
запись; старая запись не переписывается — только помечается битой.

## Отметка рабочего времени

`data/presence.jsonl`

```json
{"at":"2026-12-09T09:00:00.000Z","id":"p1a2b3","name":"Иванов","event":"start"}
{"at":"2026-12-09T12:30:00.000Z","id":"p1a2b3","name":"Иванов","event":"stop"}
```

Правила: `event` только `start` или `stop`; право `track:time`; незакрытая пара считается
до текущего момента.

## Набор правил

`data/rules.bundle.json` (ответ `GET /api/rules`)

```json
{
  "version": 1,
  "issued": "2026-12-09T07:10:00.000Z",
  "expires": "2026-12-12T07:10:00.000Z",
  "ttl_hours": 72,
  "rules": [{"id": "Р-131", "text": "…"}],
  "signature": "base64(Ed25519 системы)"
}
```

Правила: подпись проверяется при получении; просроченный набор не применяется.

## Журнал шлюза

`data/firewall_log.jsonl`

```json
{"at":"2026-12-09 07:30:28","kind":"send|reject|approve|need-approval|blocked|exec","id":"f12","task":"…","cls":"tcp|udp|icmp","file":"data/…","reason":"…"}
```

## Что считается ломающим изменением

```
Убрать поле                        → v2
Поменять тип (строка → число)      → v2
Поменять смысл поля                → v2
Поменять алгоритм подписи          → v2
Добавить необязательное поле       → остаётся v1 (читатель обязан игнорировать)
Добавить новое право в список      → остаётся v1
```

Проверку формы артефактов держит `tests/formats.js`: если формат случайно поедет — CI
покраснеет.
