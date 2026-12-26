import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pageSources } from '../lib/page-config.ts';

const NAMLU = 'https://namlu.example';
const club = { space: 'club', rights: 'write', why: 'Who has booked the room' };
const page = (sources: unknown, configuration: { namlu?: string } = { namlu: NAMLU }) => pageSources(sources, configuration.namlu);

test('a page names the Spaces it works with', () => {
  assert.deepEqual(page({ club }), { club });
  assert.deepEqual(page({ all: { space: '*', why: 'Your own list' } }), { all: { space: '*', rights: 'read', why: 'Your own list' } });
});

test('what Namlu would refuse is refused before the page is published, and says what to write', () => {
  const refused = (sources: unknown, message: RegExp, configuration?: { namlu?: string }) =>
    assert.throws(() => page(sources, configuration), (error: Error & { code?: string }) => error.code === 'page_sources_invalid' && message.test(error.message));
  for (const sources of [null, [], 'club']) refused(sources, /write an object/u);
  refused({}, /1 to 20/u);
  refused(Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`s${i}`, club])), /1 to 20/u);
  for (const name of ['Club', '1club', 'my-club', 'a'.repeat(33)]) refused({ [name]: club }, /no name for a source/u);
  refused({ club: 'club' }, /must be an object/u);
  refused({ club: { ...club, takes: ['x'] } }, /field "takes"/u);
  for (const space of [undefined, '', 'Club', 'my club', '-club']) refused({ club: { ...club, space } }, /needs "space"/u);
  refused({ club: { ...club, rights: 'admin' } }, /neither "read" nor "write"/u);
  for (const why of [undefined, '', ' a', 'a\nb', 'a\u202eb', 'a'.repeat(201)]) refused({ club: { ...club, why } }, /needs "why"/u);
  for (const configuration of [undefined, {}, { namlu: 'namlu.example' }, { namlu: `${NAMLU}/x` }, { namlu: 'file:///x' }]) refused({ club }, /needs "namlu"/u, configuration ?? {});
});
