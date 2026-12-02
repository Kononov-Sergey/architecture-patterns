# Валидация, параметры и кодирование вывода

Проверь форму и смысл данных на входе. Передавай значения в SQL параметрами. Кодируй вывод под контекст назначения.

```text
Ввод -> схема и бизнес-правила -> параметр SQL
Вывод -> кодирование под HTML или другой контекст
```

## Пример

Длина названия ограничена, ввод передаётся параметром, а при отображении текст остаётся текстом.

## Ограничения

Валидация не заменяет параметры и кодирование. Для разрешённого HTML нужна отдельная политика очистки.

## Источники

- [OWASP: Input Validation](https://cheatsheetseries.owasp.org/cheatsheets/Input_Validation_Cheat_Sheet.html)
- [OWASP: SQL Injection Prevention](https://cheatsheetseries.owasp.org/cheatsheets/SQL_Injection_Prevention_Cheat_Sheet.html)
- [OWASP: XSS Prevention](https://cheatsheetseries.owasp.org/cheatsheets/Cross_Site_Scripting_Prevention_Cheat_Sheet.html)
