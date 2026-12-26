// A terminal command that ends after the person moved on leaves the caret where they put it
// (docs/tutorial/shared/helpers/terminal-focus.ts): DESKTOP_A11Y's palette Escape went back to the
// taskbar, then a command's end pulled the caret into the terminal.
import test from 'node:test';
import assert from 'node:assert/strict';
import { followsLink, refocusAfterCommand } from '../../docs/tutorial/shared/helpers/terminal-focus.ts';

// Stand-ins for elements: only their identity matters
const element = (name: string): HTMLElement => ({ name } as unknown as HTMLElement);
const body = element('body'), textarea = element('xterm-helper-textarea'), taskbarButton = element('taskbar button');

test('a terminal takes the caret back after a command only if it still has it, or nobody does', () => {
  const terminal = { contains: (other: Node | null) => other === textarea };
  assert.equal(refocusAfterCommand(textarea, terminal, body), true, 'the caret was in the terminal');
  assert.equal(refocusAfterCommand(body, terminal, body), true, 'focus fell to <body> while it ran');
  assert.equal(refocusAfterCommand(null, terminal, body), true, 'nothing has focus');
  assert.equal(refocusAfterCommand(taskbarButton, terminal, body), false, 'the person moved to the taskbar: the caret stays there');
});

test('a click on a path in a terminal only puts the caret there; with Ctrl or ⌘, or as a tap, it opens the path', () => {
  assert.equal(followsLink({ ctrlKey: false, metaKey: false }), false);
  assert.equal(followsLink({ ctrlKey: true }), true);
  assert.equal(followsLink({ metaKey: true }), true);
  assert.equal(followsLink({}, { touch: true }), true);
});
