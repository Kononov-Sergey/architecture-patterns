# Asynchronous Request-Reply

Сервер принимает задачу, возвращает её адрес состояния и выполняет работу в воркере.

```text
POST -> сохранить задачу -> 202 + адрес состояния
Worker -> выполнить -> обновить статус
GET состояния -> pending / done / failed
```

## Пример

Создание отчёта возвращает ID сразу. Клиент опрашивает его и получает результат или причину ошибки.

## Ограничения

202 сообщает о приёме, а не об успехе. Статус и результат требуют авторизации, ограничения частоты опроса и срока хранения.

## Источники

- [Microsoft: Asynchronous Request-Reply](https://learn.microsoft.com/en-us/azure/architecture/patterns/asynchronous-request-reply)
- [RFC 9110 §15.3.3](https://www.rfc-editor.org/rfc/rfc9110.html#section-15.3.3)
