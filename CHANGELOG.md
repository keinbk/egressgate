# Changelog

Формат — [Keep a Changelog](https://keepachangelog.com/ru/1.1.0/),
версии — [SemVer](https://semver.org/lang/ru/).

## [Unreleased]

Ничего пока.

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

[Unreleased]: https://github.com/keinbk/egressgate/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/keinbk/egressgate/releases/tag/v0.1.0
