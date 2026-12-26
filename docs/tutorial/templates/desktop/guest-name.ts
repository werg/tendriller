// A readable name for a visitor without an account, such as "Calm Otter 3f". It is derived from
// the device key's short alias (name.state `alias`, its first 4 hex digits), so it stays the same
// on every visit and maps one-to-one to the alias others already see: the first byte picks the
// adjective and the animal, the second byte is the suffix.
const ADJECTIVES = ['Calm', 'Brave', 'Bright', 'Clever', 'Gentle', 'Happy', 'Jolly', 'Kind',
  'Lucky', 'Merry', 'Nimble', 'Quick', 'Quiet', 'Sunny', 'Swift', 'Witty'];
const ANIMALS = ['Otter', 'Fox', 'Owl', 'Panda', 'Heron', 'Lynx', 'Koala', 'Badger',
  'Robin', 'Seal', 'Tiger', 'Wren', 'Bison', 'Crane', 'Hare', 'Moose'];

/** The guest name for alias `alias` (4 hex digits), or null when it is not one. */
export function guestName(alias: unknown): string | null {
  if (typeof alias !== 'string' || !/^[0-9a-f]{4}$/iu.test(alias)) return null;
  const first = Number.parseInt(alias.slice(0, 2), 16);
  return `${ADJECTIVES[first >> 4]} ${ANIMALS[first & 15]} ${alias.slice(2, 4).toLowerCase()}`;
}
