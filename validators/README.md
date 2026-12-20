# Проверки Architecture Patterns

Локальная проверка целостности публичного скилла. Нужен Node.js со встроенными модулями, без дополнительных пакетов, сети и вызовов моделей.

Из корня скилла:

```sh
node validators/check.mjs
node --test tests/check.test.mjs
```

После переноса каталога укажите корень явно:

```sh
node validators/check.mjs --root /path/to/architecture-patterns
ARCHITECTURE_PATTERNS_ROOT=/path/to/architecture-patterns node --test tests/check.test.mjs
```

Приоритет корня: `--root`, затем `ARCHITECTURE_PATTERNS_ROOT`, затем каталог выше `validators/`.

Коды возврата: `0` — корпус в порядке, `1` — нарушен контракт содержимого, `2` — ошибка запуска или недоступный корень.

Проверяются `SKILL.md`, `references/graph.json`, карточки, соседи, источники, локальные ссылки, достижимость паттернов из README через карточки и маршрут повторного вебхука. Формулировки, точные счётчики и доступность внешних страниц не проверяются.
