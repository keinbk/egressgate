---
title: EgressGate — шлюз выпуска для ИИ-агентов
description: EgressGate — контроль того, что ИИ-агент имеет право выпустить: сертификаты, карантин, согласования, журнал аудита. Release gate for AI agents.
---

# EgressGate

**Шлюз выпуска артефактов для ИИ-агентов.** Агент может многое, но наружу уходит только
то, у чего есть сертификат: что это за файл, кто проверил, до какого срока годен пропуск.
Без сертификата — код 4, подпись сметчика — обязательна, карантин — для входящего.

**EgressGate is a release gate for AI agents**: certificate-bound artefacts, quarantine,
approvals, signed output and an audit log. Nothing leaves unless it carries a valid pass.

**Вторая половина — маршрутизация памяти.** У правил, навыков и знаний есть адреса
(10.1/10.2/10.3, маска — важность), вход проходит raw → mangle → маршрут → сверку с портом,
а модель получает контекст темы, а не весь реестр. Поэтому платный агент тратит меньше
токенов: типичная тема — 500–700 токенов вместо 16 000 на полный реестр.

Addresses, masks, raw/mangle, context snapshots and token economy:
[MEMORY-ROUTING.md](MEMORY-ROUTING.md).

```
сертификат   файл + проверки + срок; подделка ловится подписью (код 6)
карантин     входящее сначала проверяется, потом попадает в работу
согласования опасное действие — только с подтверждением владельца (код 7)
журнал       каждое решение и выпуск — в append-only лог
anycast      выбор исполнителя: устройство, локальная модель или очередь
мультикаст   шина событий: одна обработка — много получателей
```

## С чего начать

- [README проекта](https://github.com/keinbk/egressgate#readme) — что это и зачем
- [Демо](DEMO.md) — как выглядит путь файла через шлюз
- [Каналы и лимиты](CHANNELS.md) · [Маршрутизация](ROUTING.md) · [Архитектура](architecture.md)
- [Операции](OPERATIONS.md) · [Форматы](FORMATS.md)

## Ключевые слова

EgressGate, egress gate, release gate, AI agent safety, agent security, certificate,
quarantine, approvals, audit log, guardrails, LLM agent, MCP, multi-agent, anycast,
multicast bus, шлюз выпуска, контроль доступа ИИ-агента, сертификат, карантин, журнал аудита.

Лицензия MIT. Код: [keinbk/egressgate](https://github.com/keinbk/egressgate).
