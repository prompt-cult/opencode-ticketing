# opencode-ticketing

**Jira for your [opencode](https://opencode.ai) agents. One SQLite file.
Every session, every repo.**

A skill + companion plugin pair for [opencode](https://opencode.ai): the
ticket is the centre of attention. Create a ticket, number the todo item with
it, store the plan in the ticket, then delegate.

Install centrally and opencode auto-discovers the plugins in every session:

```sh
mkdir -p ~/.config/opencode/plugin
cp v2.2.1/ticket.ts v2.2.1/todo-protocol.ts ~/.config/opencode/plugin/
```

## Fixed-model delegation profiles

Define the lanes once, in opencode's config, and launch by name. Profiles
live under the `agents` key, each with `mode: "subagent"` so a launcher can
see it, and the model of the lane:

```jsonc
{
  "agents": {
    "sub-agent-flash-openai":   { "mode": "subagent", "model": "openai/<flash-model>" },
    "sub-agent-flash-deepseek": { "mode": "subagent", "model": "deepseek/<flash-model>" },
    "sub-agent-flash-kimi":     { "mode": "subagent", "model": "kimi/<flash-model>" }
  }
}
```

The gotchas, one line each:

- The key is `agents`: the legacy `agent` key is silently ignored for
  model resolution, so a profile parked there falls through to the runner
  default.
- `model` takes `provider/model` with an optional `#variant`.
- A profile intended for delegation without `mode: "subagent"` is
  invisible to the launcher.
- A profile's served model is recorded per message in the session store:
  verify one launch against it before trusting the profile blind.

This section is the setup half of the MODEL LAW the plugin teaches:
`ticket_help` and `ticket_rules` carry the law, this section carries the
setup. Every launch names its model or names a fixed profile — a launch
that inherits a default is a fault, and expensive models run only on the
operator's explicit word, monitored.

## Versioning

This plugin tracks opencode releases: each plugin release is tagged
`v<opencode-version>-<short-commit-sha>` (for example `v2.2.5-abc1234`),
mirroring the opencode version it has been tested against plus this repo's
commit hash, so you can tell at a glance which opencode versions a given
plugin build is known to work with. The short SHA is the commit the tag
points at.

This release was tested against **opencode v2.2.5** (the version running when
the Beam schema fix in issue #22 was verified live).

- Live site: [https://prompt-cult.github.io/opencode-ticketing/](https://prompt-cult.github.io/opencode-ticketing/)
- Full docs: [docs/src/index.md](docs/src/index.md)
- 中文文档: [README.zh-CN.md](README.zh-CN.md)
