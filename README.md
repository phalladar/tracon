# tracon-mod

Air traffic control for parallel subagents, inside Claude Code. This mod puts
[tracon](https://github.com/phalladar/tracon) in a live pane next to the chat,
in the Desktop app's Code tab as well as the terminal. Each of the session's
subagents gets a row with its state (BLOCKED, IDLE, STALLED, WORKING, DONE…),
its flags (LOOP, DENIED, OUTSIDE, COLLIDE, STALE-BASE…), what it is doing right
now, and what the judge makes of it.

> tracon is an independent project. It is not affiliated with, endorsed by or sponsored by
> Anthropic. "Claude" and "Claude Code" are trademarks of Anthropic.

## What you get

- **A pane** (`/tracon`, or it opens by itself when the first subagent starts).
  Rows sort most urgent first. Click a row to expand it and see every flag, the
  judge's verdict, and three buttons:
  - **View transcript** switches the main view to that agent.
  - **Nudge lead** sends the lead a note about the agent: its state, flags and
    suggested next steps (the same text as tracon's `n`). It is sent only when
    you press it, and a toast confirms it.
  - **Dismiss concern** clears a drifting or stuck verdict, so the judge is told
    it is settled.
- **A band above the prompt** while any agent is still active:
  `tracon · 4 agents · ⛔ 1 · ● 3 · ⛔ #15 BLOCKED`. Its **Hide** button puts it away.
- **A toast** when an agent turns bad.

## How it assesses

| Phase | What | Where |
| --- | --- | --- |
| 1 | Every 5 s the mod runs `tracon --once --json --no-judge --session <this session>` and draws the snapshot. The Python core keeps its process probes, orphan detection and branch checks. | `hooks/python.ts` |
| 2 | The mod records each subagent's tool calls, permission asks, steps, context size and turn ends straight from the engine, so the activity line is live. The judge runs through the session's own client (`$.model.complete`), not `claude -p`. | `hooks/feed.ts`, `hooks/judge.ts` |
| 3 | If tracon isn't installed or doesn't answer, the mod's TypeScript port of `signals`, `lane` and `advice` assesses that feed itself. It uses the engine's own agent status and its permission "ask", and a `git` probe for branch and base. | `hooks/signals.ts`, `hooks/lane.ts`, `hooks/advice.ts` |

The pane's second line says which engine produced the rows. Each expanded row
says it too.

## Install

You need Claude Code 2.1.316 or later. For the Python core, also install tracon
(`uv tool install tracon`). Any 0.3 release works. Releases after 0.3.0 also put
each agent's detail line and tracon's own nudge text in the snapshot. Without
tracon, the mod assesses on its own.

At the prompt of a terminal session:

```
/plugin install tracon --marketplace phalladar/tracon-mod
```

Answer `y` to add the marketplace, then pick a scope (user is first). From a shell:

```sh
claude plugin install tracon --marketplace phalladar/tracon-mod
```

In the Desktop app, where `/plugin` doesn't run: click + next to the prompt box, then
Plugins, Add marketplace with `phalladar/tracon-mod`, then Add plugin.

The repository is private, so installing needs read access to it on GitHub and a git
credential for github.com on your machine (an SSH key, or `gh auth login` then
`gh auth setup-git`).

To work on the mod from a clone instead:

```sh
claude plugin marketplace add .
claude plugin install tracon@tracon-mod
```

Installed at the user scope, the mod loads in terminal sessions and in the local
sessions the Desktop app starts. Because the marketplace is this folder, an edit
here reaches a running session with `/reload-plugins`.

To try it once without installing: `claude --plugin-dir .`

## Options

Set them in `/config` under tracon, or in `settings.json` under `pluginConfigs.tracon.options`.

| Option | Default | |
| --- | --- | --- |
| `engine` | `auto` | `auto`: tracon when it answers, else the mod's port. `python`: tracon only. `native`: the mod only. |
| `traconCommand` | `tracon` | The executable to run. |
| `judge` | `true` | The judge's check on active agents. |
| `judgeModel` | `haiku` | |
| `judgeBudgetUsd` | `1` | Estimated spend per session, after which the judge stops. |
| `toasts` | `true` | |
| `autoOpen` | `true` | Open the pane when the first subagent appears. |

The judge keeps tracon's guardrails. It checks an agent only after 5 new tool
calls and at most every 3 minutes, stops at the budget, and skips finished
agents.

## Limits

- It watches the session it runs in. To pick another session, use tracon's own TUI.
- An agent that started before the mod loaded has no brief or early history in
  the mod's feed. The Python core still reads its transcript.
- Workflow agents carry ids that the engine's agent list doesn't name.
- The mod API is early access and changes between releases.

## Develop

```sh
claude plugin validate .
claude plugin test .
```

`TRACON_MOD_DUMP=/path/to/dump.json` writes the lane and feed to that file on
every tick. It's for debugging a live session, for example a `claude -p --plugin-dir .` run.
