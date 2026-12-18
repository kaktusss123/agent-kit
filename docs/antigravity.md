# Antigravity

Поддерживается глобальная установка рабочего процесса `agent-kit` в Google
Antigravity (CLI `agy`, App 2.0, IDE): общие навыки, правила общения и Git,
`/spec` и `/dev`, нативное делегирование субагентам, `agent-kit task` и
защитный `PreToolUse` hook.

```sh
git clone https://github.com/kaktusss123/agent-kit.git ~/src/agent-kit
~/src/agent-kit/bin/agent-kit install antigravity
```

Требуются Node.js >= 24 и `git`. Если `~/.local/bin` ещё не в `PATH`, добавьте
`export PATH="$HOME/.local/bin:$PATH"` в конфигурацию оболочки. После этого
работают `agent-kit status`, `agent-kit update` и `agent-kit uninstall antigravity`.

Antigravity загружает общие навыки из `~/.agents/skills`, а настройки плагина —
из `~/.gemini/config/plugins/agent-kit`. Состояние владения хранится в
`$XDG_STATE_HOME/agent-kit/links-antigravity.tsv` (плагин) и
`$XDG_STATE_HOME/agent-kit/links-agents-skills.tsv` (общие навыки `~/.agents/skills`,
совместные с Codex). Симлинки навыков намеренно ставятся в `~/.agents/skills`, а не в
`~/.gemini/config/skills`: в Antigravity `read_file` блокирует симлинки, выходящие из
защищённого дерева `~/.gemini/`, а в `~/.agents/skills` симлинки работают напрямую и
сохраняют редактирование исходников в репозитории `agent-kit` (например, через `reflect`).
Примечание: `agy plugin list` может отображать только `Components: 1 rule`,
даже когда `plugins/agent-kit/hooks.json` активно и блокирует `PreToolUse`.

## Что устанавливается

| Путь | Источник | Назначение |
| --- | --- | --- |
| `~/.agents/skills/<name>` | `<repo>/skills/<name>` | Все общие навыки (`git-task`, `specification`, `implementation`, `code-review`, и др.) |
| `~/.agents/skills/spec` | `<repo>/agent-skills/spec` | Slash-команда `/spec` (общая с Codex) |
| `~/.agents/skills/dev` | `<repo>/agent-skills/dev` | Slash-команда `/dev` (общая с Codex) |
| `~/.gemini/config/plugins/agent-kit/plugin.json` | `<repo>/antigravity/plugin/plugin.json` | Манифест плагина Antigravity |
| `~/.gemini/config/plugins/agent-kit/rules/AGENTS.md` | `<state>/generated-antigravity/<sha256>-AGENTS.md` | Объединённые `rules/antigravity.md` + `rules/AGENTS.md` |
| `~/.gemini/config/plugins/agent-kit/hooks.json` | `<state>/generated-antigravity/<sha256>-hooks.json` | `PreToolUse` routing guard (`antigravity/hook.ts`) |

Использование плагина для правил и hooks гарантирует отсутствие конфликтов с
пользовательскими `~/.gemini/config/hooks.json` и `~/.gemini/config/AGENTS.md`,
а также позволяет включать/выключать их через `agy plugin enable/disable agent-kit`.

## Защита маршрутизации и ограничения

`plugins/agent-kit/hooks.json` запускает `antigravity/hook.ts` на `PreToolUse`:

- Блокирует (`decision: "deny"`) файловые инструменты записи (`write_file`,
  `edit_file`, `write_to_file`, `replace_file_content`,
  `multi_replace_file_content`), если цель попадает в основной checkout
  репозитория, у которого есть управляемые task worktree, или в `.git`.
- Блокирует `run_command` с сырым `git ... --no-verify`.
- Для разрешённых вызовов выходит с кодом `0` и пустым stdout — не подменяет
  нативные разрешения и песочницу Antigravity.

PATH-shim для `git` в `run_command` намеренно не инжектируется, чтобы не ломать
Standard Sandbox Mode в других репозиториях (где каталог `agent-kit` недоступен
внутри песочницы). Если клон `agent-kit` лежит вне рабочего каталога проекта,
симлинк `~/.local/bin/agent-kit` внутри песочницы будет битым (`command not found`),
пока каталог клона не разрешён на чтение в Shared-правилах Antigravity
(`read_file(<путь-к-agent-kit>/)`). Управляемые worktree создаются в
`~/.agent-kit/tasks` вне рабочего каталога проекта, поэтому при первом `/spec`
или `/dev` Antigravity запросит подтверждение (`BypassSandbox: true`) для
`agent-kit task` и команд внутри worktree (либо добавьте правило для
`~/.agent-kit/tasks` в `/permissions`).
Для мутирующих команд всегда используйте абсолютные пути управляемого
worktree, `git -C <worktree>` и `agent-kit task commit`.

## Проверки

```sh
node --test tests/antigravity/*.test.mjs
```
