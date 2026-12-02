# Architecture Patterns

Навык для выбора инженерных подходов.

## 1. Карточки проблем

Открой карточку по симптому и перейди к подходящему паттерну. В каждой записи
паттерна есть описание, текстовая схема, пример, ограничения и первоисточник.

- Часть операции сохранилась после ошибки или доменная модель зависит от схемы БД — [граница записи](references/notes/persistence.md).
- Параллельные правки теряются или вместе нарушают общий инвариант — [конкурентные изменения](references/notes/concurrency.md).
- Данные сохранились без события или событие обработалось дважды — [публикация и повторная доставка](references/notes/delivery.md).
- После таймаута неизвестно, применился ли запрос — [повтор HTTP-запроса](references/notes/http.md).
- Растёт очередь, а повторы усиливают перегрузку — [перегрузка](references/notes/overload.md).

### Веб: данные и HTTP

- [Инварианты базы данных](references/notes/database-invariants.md)
- [Устаревшие правки через HTTP](references/notes/conditional-updates.md)
- [Пагинация изменяющегося списка](references/notes/pagination.md)
- [Приложение делает слишком много запросов к БД](references/notes/query-performance.md)
- [Разные форматы ошибок API](references/notes/api-errors.md)
- [Долгие операции через HTTP](references/notes/async-http.md)
- [Кэш возвращает неподходящее значение](references/notes/caching.md)

### Веб: доступ, релизы и структура

- [Доступ к чужому ресурсу](references/notes/resource-access.md)
- [Сессия остаётся активной после смены прав](references/notes/sessions.md)
- [Приложение принимает данные и файлы извне](references/notes/untrusted-input.md)
- [Повтор POST или вебхука](references/notes/duplicate-integrations.md)
- [Старый и новый код работают одновременно](references/notes/rolling-changes.md)
- [Бизнес-правила размазаны по входам приложения](references/notes/domain-logic.md)
- [Причина задержек теряется между компонентами](references/notes/observability.md)

### Очереди, интеграции и несколько сервисов

- [Очередь растёт, задача постоянно падает](references/notes/background-queues.md)
- [Одна зависимость замедляет весь сервис](references/notes/dependency-isolation.md)
- [Запись сразу не видна при чтении](references/notes/replica-reads.md)
- [Операция в нескольких сервисах выполнена частично](references/notes/cross-service-workflows.md)
- [События пришли в другом порядке или нужна перестройка](references/notes/event-ordering.md)
- [Ответ собирается из нескольких сервисов](references/notes/cross-service-reads.md)
- [Изменение контракта ломает независимых клиентов](references/notes/contract-evolution.md)

### Распределённые системы

- [Один раздел перегружен, остальные простаивают](references/notes/partition-hotspots.md)
- [После сбоя два узла считают себя лидером](references/notes/leader-election.md)
- [Поздние события меняют уже посчитанный результат](references/notes/late-stream-events.md)
- [Резервная копия есть, восстановление не проверено](references/notes/data-recovery.md)

## 2. Прямой поиск по первоисточникам

Если подходящей карточки нет или её паттерны не подходят, выбери
[первоисточник](references/primary-sources.md) и ищи там напрямую по симптому
и нужной гарантии. Ищи также подходы, которых пока нет в локальном каталоге.
Открой страницу паттерна или точный раздел документации и проверь применимость
к условиям задачи.

Пример. Адреса клиента редактируются как один набор. Блокировки отдельных
адресов оставляют окно для конфликта на уровне набора. Если подходы карточки
конкурентных изменений не подходят, в каталоге Fowler можно найти
[Coarse-Grained Lock](https://martinfowler.com/eaaCatalog/coarseGrainedLock.html)
и проверить, подходит ли одна блокировка на весь набор.

## Поиск через JSON

Граф связывает карточки, соседние темы и источники. Список тем из корня репозитория

```sh
jq -r '.topics | keys[]' references/graph.json
```

Материал по теме и её соседям со ссылками на источники

```sh
jq --arg topic 'delivery' '
  . as $graph
  | ($graph.topics[$topic] // error("Unknown topic: " + $topic)) as $entry
  | ([$topic] + $entry.related)[]
  | . as $id
  | $graph.topics[$id]
  | {id: $id, note, sources: [.sources[] as $source | $graph.sources[$source]]}
' references/graph.json
```

Чтобы добавить паттерн, создай отдельный Markdown в `references/patterns/`
и поставь ссылки из подходящих карточек. Схему запиши текстом: одна строка
на шаг, стрелки для переходов, отдельная строка для ошибки или конфликта.
Новую книгу можно добавить в [список литературы](references/books.md).
Для стороннего текста сначала проверь разрешение на распространение конкретной
редакции и сохрани атрибуцию. В стартовом наборе авторские заметки и ссылки.
