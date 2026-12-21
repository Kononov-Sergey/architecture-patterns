# Optimistic Offline Lock

Обнаруживает конфликт при сохранении правок, если бизнес-операция длится несколько запросов и конфликты редки. Проверка версии и запись атомарны. Все пути записи обновляют версию.

```text
A и B читают документ с version=12
A сохраняет с условием version=12 -> version=13
B сохраняет с условием version=12 -> 0 строк -> конфликт
```

Правки A остаются, B перечитывает документ или предлагает пользователю объединить изменения. Версия одной строки не защищает общее условие на нескольких строках.

Источники и связи — [David Rice в каталоге Fowler](https://martinfowler.com/eaaCatalog/optimisticOfflineLock.html), [Pessimistic Offline Lock](pessimistic-offline-lock.md), [Serializable](serializable.md).
