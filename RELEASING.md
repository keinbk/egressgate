# Как выпускать версии

Версии — по [SemVer](https://semver.org/lang/ru/): `MAJOR.MINOR.PATCH`.

```
patch   исправление, ничего не ломает        0.1.0 → 0.1.1
minor   новая возможность, совместимо        0.1.0 → 0.2.0
major   несовместимое изменение              0.1.0 → 1.0.0
```

## Порядок

1. Работаешь как обычно, изменения складываешь в `CHANGELOG.md` в раздел
   `## [Unreleased]` — по одному пункту на изменение (Добавлено / Изменено /
   Исправлено / Удалено).
2. Гоняешь тесты:

```bash
npm test
```

3. Поднимаешь версию одной командой:

```bash
node tools/bump.js patch      # или minor / major
```

Скрипт сам: поднимет версию в `package.json`, перенесёт `Unreleased` в раздел с датой,
сделает коммит `release: vX.Y.Z` и поставит тег.

4. Отправляешь:

```bash
git push origin main
git push origin vX.Y.Z
```

5. На GitHub: **Releases → Draft a new release** → выбрать тег → заголовок `vX.Y.Z`,
   описание скопировать из `CHANGELOG.md`. Публикация создаёт архив исходников,
   который можно скачать.

## Что считается релизом

```
0.x   пока API и формат данных меняются свободно
1.0   когда формат сертификата и коды выхода зафиксированы
```

## Проверка перед тегом

```bash
npm test          # 17 проверок
node tools/audit_danger.js   # где удаляют данные без замка
git status --short           # не осталось лишнего
```

Если тест красный — релиза нет. Версия без зелёных тестов ничего не значит.

## Проверка перед публикацией

```
npm test                        полный прогон, все наборы
node tools/release_check.js     версия, журнал, тег, README, число наборов
```

`release_check` обязателен: он ловит рассинхронизацию, когда main, CHANGELOG, тег и Release
показывают разные версии. Без него выпуск не публикуется.

Порядок:

```
1. npm test                       всё зелёное
2. node tools/bump.js patch       версия, CHANGELOG, коммит, тег + release_check
3. git push origin main
4. git push origin vX.Y.Z
5. GitHub Release с описанием из CHANGELOG
6. node tools/release_check.js --tag vX.Y.Z   ещё раз, уже по тегу
```
