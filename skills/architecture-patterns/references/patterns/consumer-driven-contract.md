# Consumer-Driven Contracts

Потребитель описывает нужные взаимодействия. Поставщик проверяет контракт при изменении своей реализации.

```text
Consumer -> опубликовать ожидания
Provider CI -> проверить реализацию -> применить политику совместимости
```

## Пример

Клиент использует status из заказа. Удаление поля выявляется до выкладки поставщика.

## Ограничения

Контракт покрывает только заявленные взаимодействия и состояния. Он не заменяет проверку бизнес-правил и взаимодействия развернутых систем.

## Источники

- [Pact: How Pact works](https://docs.pact.io/getting_started/how_pact_works)
- [Ian Robinson: Consumer-Driven Contracts](https://martinfowler.com/articles/consumerDrivenContracts.html)
