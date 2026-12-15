# Desktop process input

Shared interactive terminals, canvases and views preview input against a
process checkpoint. The preview changes what the tab displays. It also goes
to every device that has the same shared window open, over the window's
signal group. The preview creates no signed operation and does not apply
drive writes.

## Concurrent edits

The Desktop’s high trust preference (**Settings → When my edits conflict → Apply them in order**) allows one retry of plain printable text after a cursor move within a retained process incarnation. The whole batch must simulate successfully without a pending request, staged topic or filesystem write. The ordinary submission still checks the current process basis and read versions. A new cursor can change where text lands. Choose **Ask me to review** to hold that input. Both policies hold prompts, Enter, control keys and signals on conflict.

Every process and file write moves the `procs` and `vfs` topic versions that an input assumes. When the folded outcome refuses an input only for that reason, Desktop plans the same input again under a new operation ID. It uses the original process basis, so the new plan is refused if this process changed meanwhile. Later input waits until that input is resent, and the process receives both in typing order. If the session refuses an input against its local pending order, Desktop waits for its folded outcome before planning it again. The original write might still be accepted.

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
batch with the operation ID, timestamp and topic assumptions it will submit.
When the process stages drive writes, Desktop adds `vfs.applyFrom` to that
same batch and simulates the final batch before submission. The log checks the
assumptions before applying any input or drive write.

Live previews expire and can be superseded. A preview dependent on a refused
predecessor is discarded. Independent canvas operations can be probed as a
smaller candidate batch, still with one continuation quantum. Provisional
materialization and finality are separate observations; Desktop acts on the
local outcome and never waits for finality. An outcome that rejects, conflicts
or is excluded cannot authorize a replay of a dependent unsent attempt.
