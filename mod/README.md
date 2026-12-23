# The tracon mod

Air traffic control for parallel subagents, inside Claude Code. This mod puts
[tracon](../README.md) in a live pane next to the chat,
in the Desktop app's Code tab as well as the terminal. Each of the session's
subagents gets a row with its state (BLOCKED, IDLE, STALLED, WORKING, DONE…),
its flags (LOOP, DENIED, OUTSIDE, COLLIDE, STALE-BASE…), what it is doing right
now, and what the judge makes of it.

> tracon is an independent project. It is not affiliated with, endorsed by or sponsored by
> Anthropic. "Claude" and "Claude Code" are trademarks of Anthropic.

## What you get

`/tracon` opens the pane. Rows that need you come first. Both layouts show the same facts:
state, what the agent is doing now, flags, the judge's verdict, context, edits and commits.
**View** switches the main view to that agent. **Nudge lead** sends the lead a note about the
agent: its state, flags and suggested next steps. It is sent only when you press it. **Dismiss
concern** clears a drifting or stuck verdict, so the judge is told it is settled.

**In the Desktop app** the mod stays quiet until something is wrong:

- The pane opens by itself only when an agent needs you, and not again in that session once you
  have closed it. While it is closed, a line above the prompt names the problem.
- The app's own Background tasks rows carry the state and flags worth a look, such as
  `⚑ LOOP · Speed up the ant tick`. A healthy agent's row is left alone.
- Each agent is a card. Click it for the brief, what was said, and its tool calls folded into
  one line per stretch of work. Finished agents fold into **Done (4)**.
- There are no toasts about agents.

**In the terminal** the pane opens at the first subagent, a band above the prompt counts the
agents while any is active, and a toast says when one turns bad.

## What the states and flags mean here

The engine tells the mod things a transcript can't, so it is stricter than the Python core:

| | |
| --- | --- |
| BLOCKED | A call that hasn't been let through: for 10 s while a permission prompt is up, else for 45 s. A call that is running is never blocked, however long it takes, also when auto mode's classifier was asked about it. |
| IDLE | Silent with nothing running and no model reply on its way. A long think is WORKING, until 20 minutes pass without a reply. |
| LOOP | The same call with the same result three times and no edit between. Waiting and watching (`sleep`, `Monitor`, a poll) don't count, nor does a repeat whose result changed. |
| CTX | Goes by the model's own window: a warning at 70%, bad at 85%. |
| OUTSIDE | Edited the main checkout from a worktree. Another worktree, files git ignores and refused edits don't count. |

The other flags mean what they do in [tracon](../README.md#flags).

## How it assesses

| Phase | What | Where |
| --- | --- | --- |
| 1 | Every 5 s the mod runs `tracon --once --json --no-judge --session <this session>` and draws the snapshot. The Python core keeps its process probes, orphan detection and branch checks. | `hooks/python.ts` |
| 2 | The mod records each subagent's tool calls, permission asks, steps, context size and turn ends straight from the engine, so the activity line is live. The judge runs through the session's own client (`$.model.complete`), not `claude -p`. | `hooks/feed.ts`, `hooks/judge.ts` |
| 3 | The mod's TypeScript port of `signals`, `lane` and `advice` assesses that feed. Where it heard the agent, its state and its LOOP, CTX and OUTSIDE stand; the Python core adds what only a process probe can see (ORPHANED, a shell still running) and its other flags. Without tracon the mod does it all, with a `git` probe for branch and base. | `hooks/signals.ts`, `hooks/lane.ts`, `hooks/advice.ts` |

When the `tracon` command doesn't answer, the pane says so in a few words, and `/tracon`
replies with the reason. The mod then asks it less and less often, up to every 5 minutes.

## Install

You need Claude Code 2.1.339 or later (the oldest version this one was tested on). For the
Python core, also install tracon (`uv tool install tracon`). Any 0.3 release works. Releases
after 0.3.0 also put each agent's detail line and tracon's own nudge text in the snapshot.
Without tracon, the mod assesses on its own.

At the prompt of a terminal session:

```
/plugin install tracon --marketplace phalladar/tracon
```

Answer `y` to add the marketplace, then pick a scope (user is first). From a shell:

```sh
claude plugin install tracon --marketplace phalladar/tracon
```

In the Desktop app, where `/plugin` doesn't run: click + next to the prompt box, then
Plugins, Add marketplace with `phalladar/tracon`, then Add plugin.

Installed at the user scope, the mod loads in terminal sessions and in the local
sessions the Desktop app starts.

If you installed it from the old `phalladar/tracon-mod`, remove that one first:
`claude plugin uninstall tracon@tracon-mod`, then
`claude plugin marketplace remove tracon-mod`.

To work on the mod from a clone of this repository instead, from its top folder:

```sh
claude plugin marketplace add .
claude plugin install tracon@tracon
```

The marketplace is then this folder, so an edit here reaches a running session with
`/reload-plugins`, and checking out a branch switches the mod too.

To try it once without installing: `claude --plugin-dir mod`, from the top folder

## Options

Set them in `/config` under tracon, or in `settings.json` under `pluginConfigs.tracon.options`.

| Option | Default | |
| --- | --- | --- |
| `engine` | `auto` | `auto`: both, as above. `python`: tracon's word stands wherever it answers. `native`: the mod only. |
| `traconCommand` | `tracon` | The executable to run. |
| `judge` | `true` | The judge's check on active agents. |
| `judgeModel` | `haiku` | |
| `judgeBudgetUsd` | `1` | Estimated spend per session, after which the judge stops. |
| `toasts` | `true` | A toast when an agent turns bad. Terminal only. |
| `autoOpen` | `true` | Open the pane by itself: in the terminal at the first subagent, in the Desktop app when an agent needs you. |

The judge keeps tracon's guardrails. It checks an agent only after 5 new tool
calls and at most every 3 minutes, stops at the budget, and skips finished
agents.

## What it touches

The mod is read-only toward your files. It hooks the session it runs in, and this is all it does:

| | |
| --- | --- |
| **Watches** | Each subagent's tool calls and results, permission checks, model steps and turn ends, and the lead's messages, stops and merges. It never blocks or changes a call. |
| **Runs** | `tracon --once --json --no-judge` for this session, when it is installed, and read-only `git` (`branch`, `rev-parse`, `rev-list`, `check-ignore`) in an agent's worktree. |
| **Asks a model** | The judge, through this session's own client and billed to it: the agent's brief, the lead's messages, the files it edited and its latest actions. Turn it off with `judge`. |
| **Sends** | One note to the lead when you press **Nudge lead**, never on its own and never to a subagent. |
| **Keeps** | Judge verdicts and your dismissals in Claude Code's store for the mod, and what it has seen in the session's own state. Nothing in your repository. |

## Limits

- It watches the session it runs in. To pick another session, use tracon's own TUI.
- An agent that started before the mod loaded has no brief or early history in
  the mod's feed. The Python core still reads its transcript.
- In the Desktop app, whatever takes the pane away counts as you closing it, so it won't open by
  itself again until the mod reloads. The line above the prompt still names the problem.
- Workflow agents carry ids that the engine's agent list doesn't name.
- The mod API is early access and changes between releases.

## Develop

In this folder:

```sh
claude plugin validate .
claude plugin test .
```

`TRACON_MOD_DUMP=/path/to/dump.json` writes the lane and feed to that file on
every tick. It's for debugging a live session, for example a `claude -p --plugin-dir .` run.
