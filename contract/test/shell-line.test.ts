import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shellSteps, type ShellStep } from '../shell-line.ts';

/** A step in one string: `ok: sh<…> | tendril[a, b]`. */
const say = (steps: readonly ShellStep[]): string[] => steps.map(({ when, parts }) => `${when === 'always' ? '' : `${when}: `}${parts.map(part =>
  part.kind === 'shell' ? `sh<${part.text}>` : `tendril[${part.words.map(({ raw, text }) => text ?? `?${raw}`).join(', ')}]${part.errors === 'show' ? '' : part.errors}${part.outputs.map(({ to, target }) => ` ${to} ${target.text ?? `?${target.raw}`}`).join('')}`).join(' | ')}`);

test('a line without a tendril command stays as it is', () => {
  for (const line of ['ls -l; echo $x', 'grep tendril /mnt/a.txt | wc -l', 'echo "tendril page list"', 'cat > /mnt/a.sh <<\'E\'\ntendril page list\nE\nls',
    'echo \'$(tendril page list)\'', 'ls "it\'s $(date) tendril"', 'echo "a <( tendril" "\\$(tendril x)"', '# tendril page list\nls', 'echo \'unclosed', 'if']) {
    assert.deepEqual(say(shellSteps(line)), [`sh<${line}>`], line);
  }
});

test('tendril commands are cut out at the top level, and the rest keeps its words', () => {
  const cases: [string, string[]][] = [
    ['tendril page list', ['tendril[page, list]']],
    ['  tendril  data query "a b" \'{"x": 1}\' c\\ d ""', ['tendril[data, query, a b, {"x": 1}, c d, ]']],
    ['cd /src && sed -i s/a/b/ x.ts && tendril publish --check', ['sh<cd /src && sed -i s/a/b/ x.ts >', 'ok: tendril[publish, --check]']],
    ['echo "v2" > /src/app.ts && tendril page publish', ['sh<echo "v2" > /src/app.ts >', 'ok: tendril[page, publish]']],
    ['tendril a && b || c; d | e; f', ['tendril[a]', 'ok: sh<b >', 'failed: sh<c>', 'sh<d | e; f>']],
    ['a; tendril b || c && d', ['sh<a>', 'tendril[b]', 'failed: sh<c >', 'ok: sh<d>']],
    ['tendril data query x >> "$o" >| \'a b\' | wc', ['sh<tendril data query x >> "$o" >| \'a b\' | wc>']],
    ['tendril data query x | jq .a | sort > /mnt/o', ['sh<tendril data query x | jq .a | sort > /mnt/o>']],
    ['cat f | tendril data run y - | tendril chat send - | wc', ['sh<cat f | tendril data run y - | tendril chat send - | wc>']],
    ['tendril data query x > /mnt/o 2>&1', ['tendril[data, query, x]join > /mnt/o']],
    ['a; tendril b 2>&1 > /mnt/o; tendril c', ['sh<a>', 'sh<tendril b 2>&1 > /mnt/o>', 'tendril[c]']],
    ['tendril data run x - < /mnt/i 2>/dev/null', ['sh<cat < /mnt/i> | tendril[data, run, x, -]drop']],
    ['tendril chat send - <<\'E\'\nhello; tendril x\nE\ntendril y', ['sh<cat <<\'E\'\nhello; tendril x\nE\n> | tendril[chat, send, -]', 'tendril[y]']],
    ['cat <<E > /mnt/a\nx\nE\ntendril y', ['sh<cat <<E > /mnt/a\nx\nE\n>', 'tendril[y]']],
    ['tendril data query x "$v" $(cat i) *.json ~/a {a,b} \'$v\'', ['tendril[data, query, x, ?"$v", ?$(cat i), ?*.json, ?~/a, ?{a,b}, $v]']],
    ['for i in 1 2; do echo $i; done; tendril a\nif x; then y; fi', ['sh<for i in 1 2; do echo $i; done>', 'tendril[a]', 'sh<if x; then y; fi>']],
    ['case $x in a) echo 1;; b) echo 2;; esac && tendril a', ['sh<case $x in a) echo 1;; b) echo 2;; esac >', 'ok: tendril[a]']],
    ['(cd /a; ls) | tendril chat send -', ['sh<(cd /a; ls) | tendril chat send ->']],
    ['X=1 tendril a # rest\n\n# more\ntendril b;', ['tendril[a]', 'tendril[b]']],
    ['FOO=tendril tendril a', ['tendril[a]']],
    ['tendril a &&\n  tendril b ||\n\n tendril c', ['tendril[a]', 'ok: tendril[b]', 'failed: tendril[c]']],
    ['(( x = 1 << 2 )) && tendril a', ['sh<(( x = 1 << 2 )) >', 'ok: tendril[a]']],
    ['tendril a \\\n  --flag', ['tendril[a, --flag]']],
    ['X="a b" Y=\'c d\' tendril a', ['tendril[a]']],
    ['tendril a x"y"{1,2} {}', ['tendril[a, ?x"y"{1,2}, {}]']],
    ['tendril a && [[ -f x && -f y ]] && echo k', ['tendril[a]', 'ok: sh<[[ -f x && -f y ]] >', 'ok: sh<echo k>']],
    ['[[ $x =~ ^(a|b)$ ]] && tendril a', ['sh<[[ $x =~ ^(a|b)$ ]] >', 'ok: tendril[a]']],
  ];
  for (const [line, steps] of cases) assert.deepEqual(say(shellSteps(line)), steps, line);
});

test('a pipeline goes on over the newline after its |', () => {
  const cases: [string, string[]][] = [
    // As two steps, c would run whatever a came to
    ['tendril a && tendril b |\n  tendril c', ['tendril[a]', 'ok: tendril[b] | tendril[c]']],
    ['tendril a | # why\n\n  tendril b -', ['tendril[a] | tendril[b, -]']],
    ['tendril a |& \n wc', ['sh<tendril a |& \n wc>']],
    // A here-document read at that newline is its command's, once
    ['tendril a | cat <<E |\nx\nE\n wc', ['sh<tendril a | cat <<E |\nx\nE\n wc>']],
    ['tendril chat send - <<E |\nhi\nE\n wc', ['sh<tendril chat send - <<E |\nhi\nE\n wc>']],
  ];
  for (const [line, steps] of cases) assert.deepEqual(say(shellSteps(line)), steps, line);
});

test('a # that begins a word begins a comment, after an operator too', () => {
  for (const line of ['(true)# ; tendril page archive', '((1))# ; tendril page archive']) assert.deepEqual(say(shellSteps(line)), [`sh<${line}>`], line);
  // After <(…) it is part of that word
  assert.deepEqual(say(shellSteps('cat <(true)#x; tendril a')), ['sh<cat <(true)#x>', 'tendril[a]']);
});

test('nested tendril commands stay in the OS shell, after flushing preceding edits, and background jobs stay with wait', () => {
  assert.deepEqual(say(shellSteps('echo v2 > /src/app.ts && if tendril page check; then tendril page publish; fi')), [
    'sh<echo v2 > /src/app.ts >',
    'ok: sh<if tendril page check; then tendril page publish; fi>',
  ]);
  assert.deepEqual(say(shellSteps('! tendril page check && tendril page archive')), [
    'sh<! tendril page check >',
    'ok: tendril[page, archive]',
  ]);
  assert.deepEqual(say(shellSteps('for f in *; do tendril data query "$f"; done; tendril page show')), [
    'sh<for f in *; do tendril data query "$f"; done>',
    'tendril[page, show]',
  ]);
  assert.deepEqual(say(shellSteps('echo a; (tendril data query 3 &); wait')), [
    'sh<echo a>',
    'sh<(tendril data query 3 &); wait>',
  ]);
});

test('a line with a trap outside ( ) runs whole in one shell so the trap stays live', () => {
  for (const line of ['trap \'exit 1\' ERR; tendril page check', 'tendril a; trap - EXIT', 'c() { trap x INT; }; tendril a', 'if true; then trap x ERR; fi; tendril a']) {
    assert.deepEqual(say(shellSteps(line)), [`sh<${line}>`], line);
  }
  // A trap inside ( ) ends with its subshell, so top-level tendril after it is still cut
  assert.deepEqual(say(shellSteps('(trap x EXIT; ls); echo trap; tendril a')), ['sh<(trap x EXIT; ls); echo trap>', 'tendril[a]']);
});

test('what the shell chains into a tendril command is a step of its own, with its here-documents', () => {
  const cases: [string, string[]][] = [
    // errexit ends no line at `false`, which the && takes, and does at `set -e` and `a`
    ['set -e; a; false && tendril b', ['sh<set -e; a>', 'sh<false >', 'ok: tendril[b]']],
    ['a; b && c || tendril d', ['sh<a>', 'sh<b && c >', 'failed: tendril[d]']],
    ['cat <<E && tendril a\nbody\nE', ['sh<cat <<E \nbody\nE>', 'ok: tendril[a]']],
  ];
  for (const [line, steps] of cases) assert.deepEqual(say(shellSteps(line)), steps, line);
});

test('a tendril in quoted text is no command, and an assignment that runs something stays with the shell', () => {
  for (const line of ['X="the tendril page"; echo $X', 'X="a tendril b" Y="c" echo hi', 'X=$(date) tendril a', 'X="$(tendril a)" ls', 'tendril a; [[ x']) {
    assert.deepEqual(say(shellSteps(line)), [`sh<${line}>`], line);
  }
});

test('exotic redirects and syntax errors fall back to the OS shell instead of refusing', () => {
  for (const line of ['tendril a > >(wc)', 'tendril a 3> f', 'tendril a "b', 'tendril a; if x']) {
    assert.deepEqual(say(shellSteps(line)), [`sh<${line}>`], line);
  }
});
