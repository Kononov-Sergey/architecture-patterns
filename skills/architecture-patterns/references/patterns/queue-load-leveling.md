# Queue-Based Load Leveling и Competing Consumers

Очередь сглаживает всплеск, а несколько воркеров делят работу с ограничением параллелизма.

```text
HTTP -> очередь -> воркеры с лимитом -> хранилище
Долгий перегруз -> ограничить вход или нарастить ёмкость
```

## Пример

Всплеск из 1000 задач принимается быстро. Воркеры держат число запросов к БД в заданных пределах, а глубина очереди после всплеска снижается.

## Ограничения

Очередь не создаёт пропускную способность. Следи за возрастом старейшей задачи, допустимым временем ожидания и порядком на ключ.

## Источники

- [Microsoft: Queue-Based Load Leveling](https://learn.microsoft.com/en-us/azure/architecture/patterns/queue-based-load-leveling)
- [Microsoft: Competing Consumers](https://learn.microsoft.com/en-us/azure/architecture/patterns/competing-consumers)
