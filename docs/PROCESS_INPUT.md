# Desktop process input

Shared interactive terminals, canvases and views preview input against a
process checkpoint. The preview changes what the tab displays. It also goes
to every device that has the same shared window open, over the window's
signal group. The preview creates no signed operation and does not apply
drive writes.

## Concurrent edits

The Desktop’s high trust preference (**Settings → When my edits conflict → Apply them in order**) allows one retry of plain printable text after a cursor move within a retained process incarnation. The whole batch must simulate successfully without a pending request, staged topic or filesystem write. The ordinary submission still checks the current process basis and read versions. A new cursor can change where text lands. Choose **Ask me to review** to hold that input. Both policies hold prompts, Enter, control keys and signals on conflict.

Typed input is an append to its process's input stream, ordered by the log, as keys from two people interleave on a tty. It assumes no topic version, so another tab's resize or step, a write to another process, or someone else typing into the same terminal never refuses it: input typed first runs first, wherever it arrives (Chronolog's `TerminalInput.tla`). A step's execution claim names the state it ran on; when that state moved, the claim fails, the input still lands, and the next stepper derives the step again. Input whose meaning depends on the prompt can name the input it follows (proc-tree's `inputAfter`) and then lands only right after it.

Input the log refuses after the window showed it (a permission withdrawn earlier than it was typed, a ban) stays on the window's pill until clicked, and the tray's **Refused changes** keeps it after the window closes or the page reloads. The pill hides only once the input is durable on this device, so a reload after that keeps it.

## Terminal controls

- Enter submits the current Pi prompt as one interaction. Leaving the keyboard
  idle keeps that prompt open. Other raw applications can send a short
  keystroke burst when the keyboard pauses.
- **Discard draft** removes unsigned input. Ctrl+C discards a pending Pi
  prompt. With no pending prompt it asks the process to handle an interrupt.
- A title-bar notice reports unsent input, local storage, settlement, or a
  rejection. Click the notice to retry an unavailable delivery. An already
  signed operation keeps its original ID, ordered input, timestamp and guards.
- If the prompt changed before submission, check the terminal and discard
  the draft before starting another interaction. Desktop never runs a suffix
  of a refused terminal batch. Splitting and sharing wait for pending input to
  be resolved.

Desktop retains a prepared signed-operation intent in page-scoped browser
storage before submission. It replaces that intent with an operation reference
after local custody is established. Reopening the same shared window in the
same tab checks the device's signed operation journal for that ID. A missing
receipt leaves the original attempt available to retry. Unsubmitted keystrokes
and the Private Sandbox stay in the current tab. The scratchpad's signer
controls its private processes without requiring shared writer access.
Sharing a checkpoint creates a new process with the room's rules for any
shared window: guests who may write processes type into it and fork it.
Ctrl-C and Ctrl-\ are typed input: whoever may type into a process may
interrupt it with them. Ending it (SIGTERM, SIGKILL, closing its window)
stays with its owner or an administrator, and a refused end is reported
in the Desktop's Refused changes list.

## Shared process windows

Desktop submits a launch, fork or private checkpoint promotion with its
window in one attested operation. Both topics must be in the OS domain.
A refused window leaves no new process. A recorded conflict does not
count as a successful launch. Private promotion checks the target domain
before publishing the checkpoint bytes. The bytes may still have been
published if the subsequent transaction fails.

## Execution

Desktop captures the process incarnation, step, checkpoint and state roots
alongside the process and VFS topic versions. It simulates a single frozen
batch with the operation ID and timestamp it will submit.
When the process stages drive writes, Desktop adds `vfs.applyFrom` to that
same batch and simulates the final batch before submission. Starts, steps and
signals get theirs from one function, `withProcessWrites`
(`@tendriller/core/process-writes`): a batch without it loses the files.

A text longer than a process takes at once goes in pieces, each a batch of its own
(`@chronolog/wasm-os/typed-input`). A piece that finds no room waits until the
process has changed.

A device that steps a program counts its steps in a row of which nothing shows
(`silent-steps.mjs`). After 2,000 it stops and the window asks, with what
the program took so far. *Keep running* goes on from the last step. The count is the device's own: another device that shows the window, or a reload, begins anew.

Live previews expire and can be superseded. A preview dependent on a refused
predecessor is discarded. Independent canvas operations can be probed as a
smaller candidate batch, still with one continuation quantum. Provisional
materialization and finality are separate observations; Desktop acts on the
local outcome and never waits for finality. An outcome that rejects, conflicts
or is excluded cannot authorize a replay of a dependent unsent attempt.
