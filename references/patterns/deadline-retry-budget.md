# Сквозной deadline и бюджет повторов

Передавай оставшийся срок по цепочке. Ограничивай долю повторов при ошибках, чтобы сохранить ёмкость для новых запросов.

```text
HTTP deadline -> шаг A -> остаток бюджета для B
Исчерпан срок или лимит повторов -> прекратить работу
```

## Пример

Если каталог потратил 800 мс из 1 секунды, необязательный блок получает только оставшийся бюджет либо пропускается.

## Ограничения

Отмена затратной работы зависит от поддержки нижним уровнем. Истёкший deadline не доказывает, что внешний побочный эффект не произошёл.

## Источники

- [Google SRE: Addressing Cascading Failures](https://sre.google/sre-book/addressing-cascading-failures/)
- [AWS: Timeouts, retries, and backoff with jitter](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/)
