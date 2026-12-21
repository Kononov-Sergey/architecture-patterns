# Offset и cursor pagination

Offset отбрасывает первые N результатов. Курсор задаёт границу по значениям упорядоченных полей.

```text
Страница 1 -> вернуть курсор (created_at, id)
Страница 2 -> строки после этой пары в том же порядке
```

## Пример

Список заказов сортируется по created_at и id. У двух строк с одинаковым временем разные позиции. Индекс с подходящими ведущими полями позволяет читать от границы.

## Ограничения

Cursor не фиксирует снимок. Удаления, смена ключа сортировки и новые строки могут менять состав обхода. Offset удобен при небольшом списке и переходе к номеру страницы.

## Источники

- [PostgreSQL: LIMIT/OFFSET](https://www.postgresql.org/docs/18/queries-limit.html)
- [PostgreSQL: индексы и ORDER BY](https://www.postgresql.org/docs/18/indexes-ordering.html)
- [Relay: Cursor Connections](https://relay.dev/graphql/connections.htm)
