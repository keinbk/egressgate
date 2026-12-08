# Changelog

Формат — [Keep a Changelog](https://keepachangelog.com/ru/1.1.0/),
версии — [SemVer](https://semver.org/lang/ru/).

## [Unreleased]

Ничего пока.

## [0.2.1] — 2026-12-08

### Добавлено

- `tools/demo.js` — демонстрация за 30 секунд: классификация, отказ без сертификата,
  вопрос, который держит поток, сертификат на хеш, подмена файла и отказ.
  Запуск: `node tools/demo.js` или `npm run demo`.

### Исправлено

- `tools/bump.js` больше не создаёт пустой раздел, если версия уже описана.

## [0.2.0] — 2026-12-08

### Добавлено

- `tools/ports.js` — каналы входа: канал определяет обработчик (`mail:сметы`, `mail:акты`,
  `telegram:голос`, `file:drop`, `webhook:тревога`). Диспетчеризация: raw → метки → класс потока → обработчик.
- `tools/labels.js` — метки (mangle): деньги, срочно, внешнее, акт, счётчики, сеть, печать,
  гарантия; объект и приоритет. Метки влияют на маршрут и очередь, но ничего не блокируют.
- `tools/prefilter.js` — raw-фильтр до очереди: тип файла, размер, рассылки, дубликаты по хешу.
- `tests/ports.js` — 12 проверок каналов, меток и отсева.

### Изменено

- `npm test` прогоняет оба набора: smoke (17) и ports (12).

## [0.1.0] — 2026-12-08

### Добавлено

- `tools/firewall.js` — типы потока TCP/UDP/ICMP, таблица соединений, сертификаты
  (хеш файла + срок годности), подтверждения владельца, журнал решений.
- `tools/bus.js` — шина событий: unicast, multicast с дедупликацией, broadcast
  с подтверждением и лимитом.
- `tools/exec.js` — единственный путь для опасных команд: разрешено, нужно
  подтверждение, запрещено навсегда.
- `tools/lib/guard.js` — замок на удаление: временные файлы свободно, данные только
  с подтверждением.
- `tools/anycast.js` — выбор модели по состоянию устройства и сложности задачи.
- `tools/rate.js` — лимит событий в окне.
- `tools/audit_danger.js` — статический аудит: где код удаляет данные без замка.
- `tests/smoke.js` — 17 проверок основного поведения.
- Документация: `README.md`, `README.ru.md`, `docs/architecture.md`.

[0.2.1]: https://github.com/keinbk/egressgate/releases/tag/v0.2.1
[Unreleased]: https://github.com/keinbk/egressgate/compare/v0.2.1...HEAD
[0.2.0]: https://github.com/keinbk/egressgate/releases/tag/v0.2.0
[0.1.0]: https://github.com/keinbk/egressgate/releases/tag/v0.1.0
