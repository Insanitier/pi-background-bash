# pi-background-bash

Pi extension replacing `bash` with native foreground Bash plus detached background tasks.

## Install

```bash
pi install git:github.com/Insanitier/pi-background-bash
```

Run commands with `bash` normally. They start in the foreground from the agent's perspective. If a command is still running after 180 seconds (3 minutes), the tool returns a task ID and the **same process and log** continue in the background. There is no separate background-start option.

`background_task` supports `list`, `kill`, and `wait` for existing tasks. Completion is reported automatically, so there is no need to poll. `wait <id> [seconds]` blocks for a bounded while (default 30s, max 60s, `0` looks now) and returns the outcome or a snapshot without stopping the task. `kill` waits for the process group to stop. If it times out, the task stays visible; retry with `force: true` only if needed.

Every card has the same shape — description (command, task ID), a bounded tail of the output, the log path, then the outcome on the last line:

```
"uv run train.py" (3m10s, bg-48c840e0)
Epoch 1/6  loss=2.31
Epoch 2/6  loss=1.98
Log: /tmp/pi-background-bash/<session>/bg-48c840e0.log
Status: completed
```

Excerpts are sanitized (escape sequences and control characters are stripped) and take the first and last whole lines, split evenly, so a table's header survives alongside the error at the end. Success and user-killed cards get 1 KB / 20 lines; failures get 8 KB / 100 lines, because that is where the evidence is. The model reads the log with `bash` when it needs more than a card's excerpt.

Foreground `bash` calls return a head-and-tail excerpt of up to 4 KB. After 2 seconds, calls still running can stream progress. Escape before handover kills the foreground process group and returns `Command aborted.` with the recent output and log path. Normal foreground completion removes its temporary log.

The handover card says to `wait` only when the next step depends on the result. Otherwise, continue independent work or end the turn and let the completion notice arrive. A wait that times out or is cancelled leaves the job running and does not suppress its completion notice.

`/bg` → **Show Output** opens a read-only log view that follows new output. Use ↑/↓ or Page Up/Page Down to scroll, End to follow again, and Esc or `q` to close. The viewer reads a bounded tail; the full session log stays at the displayed path. Completed and stopped records remain in `/bg` until removed. Exiting Pi stops running jobs and keeps their logs, but does not restore running jobs in a later session. Keep the command in the submitted shell's foreground; manually detaching with `&`, `nohup` or `setsid` is outside this workflow.

With **Pi Tidy 0.14+**, background jobs appear under the Bash call that handed them over. Completion is delivered through `steer` when the model needs to be notified. If a wait already delivered the outcome, or the model stopped the job itself, a quiet completion record updates Tidy without waking the agent. Pi Tidy and `pi-processes` are not required.

## uv mode (always on)

Python tooling is routed through [uv](https://docs.astral.sh/uv/), absorbing the interception design from [mitsuhiko/agent-stuff's uv extension](https://github.com/mitsuhiko/agent-stuff). Like upstream it is unconditional: there is no setting and no env var.

- `pip`, `pip3`, `poetry` and `python -m pip|venv|py_compile` are refused, with the uv equivalent in the error, explicit interpreter paths (`.venv/bin/python -m pip`) included, which a PATH shim alone cannot see.
- `python` and `python3` run through `uv run` on the environment uv itself would have chosen — a project's `.venv`, an activated venv, `.python-version` — so `sys.prefix` and `sys.executable` are that environment's. Without uv they fall back to the interpreter that was already first on `PATH`, so a machine without uv keeps a working python (upstream exits 127 there).
- Which interpreter that is stays uv's call, not the shim's: `--python` with whatever `python3` sat next to the shim did not merely pick an interpreter, it made uv rebuild the environment around that one and throw away what was installed in a project's `.venv`. The shim asks `uv python find` instead and hands that answer back — with the shim directory off `PATH` for that one call, because uv identifies an interpreter by running it and a probe that lands on the shim re-enters uv.
- Blocking pip is the policy rather than a routing choice, so it stays blocked even without uv.
- Nothing else is touched: the shim directory is only prepended to `PATH` inside the spawned shell.

`npm test` runs the regression net (`verify.mjs`): module load, the background guidance, the card shape and ordering, sanitized tails, the completion rules above, deliberate stops, and the footer status clearing without a widget.
