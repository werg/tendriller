import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spelledCommands } from '../shell-words.ts';

/** `when words <stdin`, one for each command, and whether the line is nothing else. */
const read = (line: string): [string[], boolean] => {
  const { commands, whole } = spelledCommands(line);
  return [commands.map(({ when, words, stdin }) => `${when} ${words.join('|')}${stdin === null ? '' : ` <${stdin}`}`), whole];
};

test('a line of tendril commands alone needs no shell', () => {
  for (const [line, ...commands] of [
    ['tendril page list', 'always page|list'],
    ['  tendril data run add \'{"a": "$x"}\' ; tendril  help', 'always data|run|add|{"a": "$x"}', 'always help'],
    ['tendril page check && tendril page publish || tendril chat send "it\'s \\"broken\\""', 'always page|check', 'ok page|publish', 'failed chat|send|it\'s "broken"'],
    ['tendril page check &&\n  # when it builds\n  tendril page publish\ntendril page releases', 'always page|check', 'ok page|publish', 'always page|releases'],
    ['tendril chat send \\\n  a\\ b"c"\'d\'  # said', 'always chat|send|a bcd'],
    ['tendril chat send ""', 'always chat|send|'],
    ["tendril source commit 'Add it' --patch - <<'END'\n{\"a.ts\": \"$x\"}\nEND\ntendril page check", 'always source|commit|Add it|--patch|- <{"a.ts": "$x"}\n', 'always page|check'],
    ['tendril source commit m --patch - <<-END && tendril page check\n\t{"a": 1}\n\tEND', 'always source|commit|m|--patch|- <{"a": 1}\n', 'ok page|check'],
    ['tendril chat send a#b=c!', 'always chat|send|a#b=c!'],
    ['tendril data run clear {}', 'always data|run|clear|{}'],
  ] as const) assert.deepEqual(read(line), [commands, true], line);
});

test('what only a shell can say goes to a shell, and what the line spells out in it is known', () => {
  for (const [line, ...commands] of [
    ['ls'], [''], ['# tendril page publish'], ['echo tendril page publish'], ['X=1 tendril page list'], ['./tendril page list'],
    ['tendril chat send $x'], ['tendril chat send "$x"'], ['tendril chat send `date`'], ['tendril chat send *.md'], ['tendril chat send {a,b}'], ['tendril chat send {}{a,b}'], ['tendril chat send ~'],
    ['tendril chat send $(cat x)'], ["tendril chat send 'a"], ['tendril chat send "a'], ['bash -c "tendril page publish"'], ["$'tendril' page publish"],
    ['tendril source commit m --patch - <<END\n$x\nEND'], ['tendril source commit m --patch - <<END\nx'],
    ['./build.sh && tendril page publish', 'ok page|publish'],
    ['tendril page list | grep a', 'always page|list'],
    ['tendril page list > /mnt/list 2>&1', 'always page|list'],
    ['tendril page list 2>/dev/null extra &', 'always page|list|extra'],
    ['if tendril page check; then tendril page publish; else tendril chat send no; fi', 'always page|check', 'always page|publish', 'always chat|send|no'],
    ['while ! tendril page check; do sleep 1; done', 'always page|check'],
    ['{ tendril page check; }', 'always page|check'],
    ['(tendril page check)', 'always page|check'],
    ['url=$(tendril page publish) && echo "$url"', 'always page|publish'],
    ['tendril chat send $(tendril page publish) ok', 'always page|publish'],
    ['tendril chat send - <<< hello', 'always chat|send|-'],
    ['echo a\ntendril page publish\n', 'always page|publish'],
    // Quoted text and a here-document are data, whatever they say
    ["echo $'\\'; tendril page delete x ; \\''"],
    ['echo "$(grep "; tendril page delete x; " f)"'],
    ['echo ${x:-; tendril page delete x;}'],
    ['cat <<\\END > n\ntendril page delete x\nEND\nsh n'],
    ['cat <<"$E" > n\ntendril page delete x\n$E\ntendril page check', 'always page|check'],
  ] as const) assert.deepEqual(read(line), [commands, false], line);
});
