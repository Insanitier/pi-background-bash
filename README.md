# pi-background-bash

Pi extension replacing `bash` with native foreground Bash plus detached background tasks.

## Install

```bash
pi install git:github.com/Insanitier/pi-background-bash
```

Run commands with `bash` normally. They start in the foreground from the agent's perspective. If a command is still running after 180 seconds (3 minutes), the tool returns a task ID and the **same process and log** continue in the background. There is no separate background-start option. Commands use Bash's normal environment and command lookup; the extension does not intercept Python tooling.

The `bg` tool manages existing tasks:

- `bg list` lists running background tasks.
- `bg result <id>` returns immediately: a snapshot for a running task, or the final outcome for a finished task. Pass `wait: true` to wait for exit without a timeout. Escape cancels the wait, not the background process.
- `bg kill <id>` requests a normal stop and checks that the process group exits. If the stop times out, the task stays visible and `/bg` offers **Force kill**.

Every card has the same shape — description (command, task ID), a bounded tail of the output, the log path, then the outcome on the last line:

```
"python train.py" (3m10s, bg-48c840e0)
Epoch 1/6  loss=2.31
Epoch 2/6  loss=1.98
Log: /tmp/pi-background-bash-<suffix>/bg-48c840e0.log
Status: completed
```

Excerpts are sanitized (escape sequences and control characters are stripped) and take the first and last whole lines, split evenly, so a table's header survives alongside the error at the end. Success and user-killed cards get 1 KB / 20 lines; failures get 8 KB / 100 lines, because that is where the evidence is. The model reads the log with `bash` when it needs more than a card's excerpt.

Foreground `bash` calls return a head-and-tail excerpt of up to 4 KB. After 2 seconds, calls still running can stream progress. Escape before handover kills the foreground process group and returns `Command aborted.` with the recent output and log path. Normal foreground completion removes its temporary log.

Use `result` with `wait: true` only when the next step depends on the final result. Otherwise, continue independent work or end the turn and let the completion notice arrive. Reading the final result suppresses a pending wake; a running snapshot or a cancelled wait does not.

In `/bg`, **Kill** requests a stop without asking for a reason. **Force kill** is offered only after a stop times out. **Show Output** opens a read-only log view that follows new output. Use ↑/↓ or Page Up/Page Down to scroll, End to follow again, and Esc or `q` to close. The viewer reads a bounded tail; the full log stays at the displayed path, in a private temporary directory for the session. Completed and stopped records remain in `/bg` until removed. Exiting Pi stops running jobs and keeps their logs, but does not restore running jobs in a later session. Keep the command in the submitted shell's foreground; manually detaching with `&`, `nohup` or `setsid` is outside this workflow.

With **Pi Tidy 0.14+**, background jobs appear under the Bash call that handed them over. Completion is delivered through `steer` when the model needs to be notified. If `result` delivers the final outcome before the wake is sent, or the job was deliberately stopped, a quiet completion record updates Tidy without waking the agent. If a wait is active when the task is stopped, it returns the stopped outcome when the process group exits. Pi Tidy and `pi-processes` are not required.

`npm test` runs the regression net (`verify.mjs`): module load, the background guidance, the card shape and ordering, sanitized tails, the completion rules above, deliberate stops, and the footer status clearing without a widget.
