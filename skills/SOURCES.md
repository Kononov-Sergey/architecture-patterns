# Источники и условия использования

KS Skills и авторские материалы распространяются по [MIT](../LICENSE). Сторонние компоненты сохраняют условия из собственных файлов лицензий.

В каталогах сохранены адаптированные редакции. Ссылки указывают на публичные версии для сравнения. Местные правки могут отличаться от этих версий. При переносе сохраняйте лицензии вместе с каталогами.

Владелец проекта переработал [backend-arch-brief](backend-arch-brief/SKILL.md), [full-prepare](full-prepare/SKILL.md) и [preferred-models](preferred-models/SKILL.md) под свой рабочий процесс. Первоначальные источники этих редакций не установлены.

- [t3dotgg/tstack](https://github.com/t3dotgg/tstack/tree/b4260d887cf22bd26617cdf86847138577d46414) — babysit-pr, catch-up, file-pr, full-send, full-stop, leaving-pr-comments, sol-loop (MIT).
- [mattpocock/skills](https://github.com/mattpocock/skills/tree/4bf7591fb2a5645c31b01f8035037f02d2631acb) — codebase-design, diagnosing-bugs, domain-modeling, improve-codebase-architecture, prototype, retro, teach, writing-for-agents, ww (MIT).
- [addyosmani/agent-skills](https://github.com/addyosmani/agent-skills/tree/6d9652ef3c1d10676d2bd61284e66c86cd3c6b41) — code-review-and-quality, incremental-implementation, interview-me, planning-and-task-breakdown, security-and-hardening, spec-driven-development, test-driven-development, using-agent-skills (MIT).
- [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail/tree/c01848810e995f356b91dfcf5d1d24fa8c5dda67) — ponytail, ponytail-audit, ponytail-debt, ponytail-gain, ponytail-help, ponytail-review (MIT).
- [tanstack-skills/tanstack-skills](https://github.com/tanstack-skills/tanstack-skills/tree/6f5521ecbdfbfa3d54d335eba6c8b4df0b804c03) — tanstack-form, tanstack-query, tanstack-router (MIT).
- [prisma/skills](https://github.com/prisma/skills/tree/76973cd0a86111a590b20fa3a2f7549b2eba0988) — prisma-cli, prisma-client-api (MIT).
- [supabase/agent-skills](https://github.com/supabase/agent-skills/tree/c9be0e931b7930f7d02126d04774d904c381e7d7) — supabase-postgres-best-practices (MIT).
- [antfu/skills](https://github.com/antfu/skills/tree/d02c48452d782231e4c32d7069cde731a4c7db42) — vitest (MIT).
- [vitest-dev/vitest](https://github.com/vitest-dev/vitest/tree/ea1c44fb581978421f9f0901ce8c635970ea72fb) — vitest (MIT).
- frontend-design — [условия распространения](frontend-design/LICENSE.txt).

Для ww исходная команда называется wait-what. Для vitest указаны отдельно источник генерации и исходный проект. Памятки в references/shared взяты из указанной версии addyosmani/agent-skills.

Telegram Bot Builder — [VibeShip](https://github.com/vibeforge1111/vibeship-spawner-skills/tree/70b2e1062fc6a38fce854226c27097a87732cb5f/maker/telegram-bot-builder) (Apache-2.0), [вариант Markdown](https://github.com/sickn33/antigravity-awesome-skills/blob/5eb7697aef4fbe2aa493edfe80596cec7e814b5c/plugins/agentic-awesome-skills/skills/telegram-bot-builder/SKILL.md) (MIT с указанием исходной Apache-2.0).

## Внешние скиллы

[Подготовка Obsidian CLI и двух скиллов OpenRouter](../external/README.md) из закреплённых источников с проверкой SHA-256.

## Проверка состава

Из корня репозитория запустите `python3 tests/check_skills.py` для локальной сверки 43 каталогов и трёх внешних источников. Команда `python3 tests/check_skills.py --download` дополнительно загрузит внешние файлы во временный каталог, проверит их состав и защиту от перезаписи. Обе проверки обходятся без запуска скиллов.

На закреплённых ревизиях `obsidian-cli`, `openrouter-models` и `openrouter-typescript-sdk` нет стандартной лицензии. В манифесте у них `license: null`. Оригиналы скачиваются отдельно с согласия пользователя и не входят в npm-архив. Для локальных оригиналов используйте `--local-external <каталог>`.
