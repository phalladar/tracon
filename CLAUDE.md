# tracon-mod

tracon as a Claude Code mod (a function-hooks plugin): a live pane of this session's subagents.
Its sibling repo `../tracon` is the Python core (TUI, web view, CLI). Read that repo's CLAUDE.md
for the product rules; they apply here too.

## Commands

```sh
claude plugin validate .     # manifest + hooks module, as the engine reads them
claude plugin test .         # tests/*.test.ts(x), run in the engine's own kit
claude --plugin-dir .        # a session with the mod loaded
```

Type-check: once the engine has loaded the mod, `tsc -p .`. Before that, use a tsconfig outside
the repo whose `include` names the engine's `claude-code.d.ts`, `hooks`, `types` and `tests`.

## Layout (data flows top to bottom)

- `hooks/feed.ts`: engine events to `Ev`s per agent. **The only module that knows how a tool
  call is summarised** (it mirrors `tracon/transcript.py`). Paths use forward slashes.
- `hooks/signals.ts`: port of `signals.py`. Pure; `now` is epoch ms. The engine's agent status
  (`completed`/`waiting`/`killed`) and the permission check's `ask` replace transcript guesses.
- `hooks/lane.ts`: rows. When the Python snapshot has the agent, its row wins; the mod's
  port fills in otherwise. It adds COLLIDE (native rows), judge flags and the live activity line.
- `hooks/judge.ts`: tracon's judge prompt and guardrails, pure. `register.tsx` calls `$.model.complete`.
  Bump `PROMPT_FORMAT` when `buildPrompt`'s layout changes.
- `hooks/advice.ts`: port of `advice.py` (the nudge text).
- `hooks/python.ts`: argv and parsing for `tracon --once --json --no-judge --session <id>`.
- `hooks/view.tsx`: the pane and band. Pure drawing from the surface's element table.
- `hooks/register.tsx`: the hooks, timers (tick 2 s, Python and probes 5 s, judge 10 s) and
  handlers. Module state lives in `S`; the feed is checkpointed to `$.state`, the judge's book
  to `$.store`.
- `types/index.d.ts`: shared types and the `$.state` contract.

## Rules

- Every function that takes `$` is declared at the top of `register.tsx`. The validator refuses
  `$` passed to a closure.
- Never wrap the Agent/Task tool in a hook (`NOT_SPAWN`), and never await `next` in `agent.spawn`.
  A hook that sits around a spawn would sit around the agent's whole run.
- Observer hooks have no `.catch`. If one fails, the tool call goes ahead.
- The only write into the conversation is the nudge, sent from the person's press. If the lead
  is mid-turn it goes in with `$.session.append`, otherwise as a turn of its own with
  `$.prompt.submit`. Never send automatically, never to a subagent.
- No writes to `~/.claude/` or a watched repo. `$.fs.write` is used only for `TRACON_MOD_DUMP`.
- Colours and naming follow `../tracon/CLAUDE.md`. Status uses good/warning/serious/critical
  plus an icon; activity uses edit blue / shell orange / read aqua. No "Claude" in names.
- A new state or flag: add it to `signals.ts` (or `lane.ts` if it needs several agents) with a
  test built on `tests/build.ts`, matching the Python core where it has the same flag.
- The pane tests run on both `terminal` and `desktop`. A test answers every `$` call beneath the
  mod (`ui.toast`, `agent.list`, `process.run`, ...); the kit names any call that has no answer.
