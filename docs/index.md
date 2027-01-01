---
title: EgressGate — инфраструктура сети исполнителей
description: EgressGate — сеть исполнителей (люди, агенты, сервисы), которая маршрутизирует работу, подключает и координирует их, а интеллектуальный контур решает, кому, что и на каких правах выпускать. Сертификаты, карантин, согласования, журнал аудита. Infrastructure for a network of executors.
---

# EgressGate

**Инфраструктура сети исполнителей: людей, агентов и сервисов.** Она маршрутизирует работу
между ними, подключает и координирует их, а интеллектуальный контур решает, кому, что
и на каких правах выпускать. Человек здесь не оператор системы, а участник: он работает
с компаньоном, и вместе они создают, используют и обслуживают эту сеть.

**EgressGate is infrastructure for a network of executors**: it routes work between people,
agents and services, connects and coordinates them, and an intelligent control loop decides
who gets what, on which rights. A person is a participant, not an operator.

**Шлюз выпуска.** Наружу уходит только то, у чего есть сертификат: что это за файл, кто
проверил, до какого срока годен пропуск. Без сертификата — код 4, подпись сметчика —
обязательна, карантин — для входящего.

**EgressGate is a release gate**: certificate-bound artefacts, quarantine, approvals,
signed output and an audit log. Nothing leaves unless it carries a valid pass.

[Концепция и таблица «слово → механизм → тест»](CONCEPT.md).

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
- [Босс ↔ Компаньон](COMPANION.md) — разговор, в котором важное становится памятью, а память — выпуском
- [Демо](DEMO.md) — как выглядит путь файла через шлюз
- [Каналы и лимиты](CHANNELS.md) · [Маршрутизация](ROUTING.md) · [Архитектура](architecture.md)
- [Операции](OPERATIONS.md) · [Форматы](FORMATS.md)
- [Архив правил и навыков](ARCHIVE.md) — истёкшее не удаляем, поднимаем новой арендой
- [Компас](KOMPAS.md) — короткая сводка состояния проекта и памяти
- [Контракт участника](PARTICIPANT-CONTRACT.md) — agent / service / human, общий поток
- [Модули и границы](MODULES.md) — память, исполнение, управление, выпуск

## Ключевые слова

EgressGate, egress gate, release gate, AI agent safety, agent security, certificate,
quarantine, approvals, audit log, guardrails, LLM agent, MCP, multi-agent, anycast,
multicast bus, шлюз выпуска, контроль доступа ИИ-агента, сертификат, карантин, журнал аудита.

Лицензия MIT. Код: [keinbk/egressgate](https://github.com/keinbk/egressgate).
