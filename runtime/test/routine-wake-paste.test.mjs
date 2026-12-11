import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

// Bundle only the paste helper so the test does not need the modal's DOM.
const built = await build({
  stdin: {
    contents: "export { splitRoutineWakePaste } from './src/utility/modals.ts';",
    resolveDir: new URL('..', import.meta.url).pathname,
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'browser',
  write: false,
  treeShaking: true,
});
const { splitRoutineWakePaste } = await import(`data:text/javascript,${encodeURIComponent(built.outputFiles[0].text)}`);

const fireUrl = 'https://api.anthropic.com/v1/claude_code/routines/trig_01ABCDEFGHJKLMNOPQRSTUVW/fire';
const token = 'sk-ant-oat01-ExampleTokenValue_1234567890';

test('splits a fire URL and token pasted together', () => {
  assert.deepEqual(splitRoutineWakePaste(`Fire URL\n${fireUrl}\nToken\n${token}\n`), { fireUrl, token });
  assert.deepEqual(splitRoutineWakePaste(`${token} ${fireUrl}`), { fireUrl, token });
});

test('finds either part alone and ignores other text', () => {
  assert.deepEqual(splitRoutineWakePaste(fireUrl), { fireUrl });
  assert.deepEqual(splitRoutineWakePaste(token), { token });
  assert.deepEqual(splitRoutineWakePaste('https://example.com/routines/trig_01ABCDEFGH/fire'), {});
  assert.deepEqual(splitRoutineWakePaste('hello'), {});
});

test('takes the whole token, never a prefix of it', () => {
  const dotted = 'sk-ant-oat01-ExampleTokenValue_1234567890.withSuffix';
  assert.deepEqual(splitRoutineWakePaste(`Fire URL\n${fireUrl}\nToken\n${dotted}\n`), { fireUrl, token: dotted });
  assert.deepEqual(splitRoutineWakePaste(`${dotted} ${fireUrl}`), { fireUrl, token: dotted });
  // A candidate the server would refuse (under 32 or over 512 characters) is not a token
  assert.deepEqual(splitRoutineWakePaste(`${fireUrl} sk-ant-short.x`), { fireUrl });
  assert.deepEqual(splitRoutineWakePaste('sk-ant-' + 'Q'.repeat(510)), {});
});
