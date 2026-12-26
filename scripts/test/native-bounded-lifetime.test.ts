import test from 'node:test';
import assert from 'node:assert/strict';
import { connectOrStartNativeSession } from '../../session/native.ts';
import { tempDir } from './helpers/temp-dir.ts';
import { fake } from './helpers/fake.ts';

type ConnectOptions = Parameters<typeof connectOrStartNativeSession>[0];

test('bounded detach and close share one owned cleanup', async t => {
  const directory = tempDir(t, 'native-bounded-');
  let closes = 0;
  const owned = await connectOrStartNativeSession(fake<ConnectOptions>({
    directory,
    bounded: true,
    openOwner: async () => ({
      session: fake({}),
      attach: () => { throw Error('unused'); },
      close: async () => { closes++; },
    }),
  }));
  await Promise.all([owned.detach(), owned.close(), owned.close()]);
  assert.equal(closes, 1);
});

test('cancelled bounded opening disposes a late owner and does not return it', async t => {
  const directory = tempDir(t, 'native-cancel-');
  const signal = new AbortController();
  let closes = 0;
  await assert.rejects(connectOrStartNativeSession(fake<ConnectOptions>({
    directory,
    bounded: true,
    signal: signal.signal,
    openOwner: async () => {
      signal.abort();
      return {
        session: fake({}),
        attach: () => { throw Error('unused'); },
        close: async () => { closes++; },
      };
    },
  })), { name: 'AbortError' });
  assert.equal(closes, 1);
});
