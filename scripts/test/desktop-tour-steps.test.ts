// The tour a visitor gets, from the module the page loads (together.ts). Its Freedoom step was written but
// nothing imported it, so no visitor ever saw it: importing games-tour.ts here would hide that again.
import test from 'node:test';
import assert from 'node:assert/strict';
import '../../docs/tutorial/templates/desktop/together.ts';
import { tourSteps } from '../../docs/tutorial/templates/desktop/tour.ts';
import { fake } from './helpers/fake.ts';

const steps = (has: string[], canWrite: boolean) =>
  tourSteps(fake({ has: (id: string) => has.includes(id), state: () => ({ windows: [], people: [], canWrite }) }));

test('the page\'s own tour offers multiplayer Freedoom, right after inviting someone', () => {
  const list = steps(['freedoom', 'life', 'notebook'], true);
  assert.deepEqual(list.slice(0, 3).map(step => step.id), ['invite', 'freedoom', 'shell']);
  const doom = list[1]!;
  assert.match(doom.title, /Freedoom together, peer to peer/i);
  assert.match(doom.body, /no game server/);
  assert.equal(doom.act?.label, 'Invite a player');
  assert.equal(typeof list.find(step => step.id === 'life')?.done, 'function', 'the Life step that ends on a real move');
});

test('a desktop without the game, or a visitor who cannot write, is not offered it', () => {
  assert.equal(steps(['life'], true).some(step => step.id === 'freedoom'), false);
  assert.equal(steps(['freedoom'], false).some(step => step.id === 'freedoom'), false);
});
