// `tendril` in a page's own shell: in a script, a loop, `$(…)` or a terminal. The program there only asks, at an address
// that exists nowhere (`/dev/http`), and whoever runs the shell answers, with the rights of the person who typed the
// line (contract/tendril-commands.ts has the commands).

export const TENDRIL_ORIGIN = 'https://tendril.internal';

const BODY = `  at= ask= reads= in=
  for word; do
    case $word in -|--*=-) reads=1;; esac
    case $word in *[!a-z-]*|-*) ;; *) [ $((\${#at} + \${#word})) -gt 40 ] || at+=/$word;; esac
    word=\${word//%/%25}; word=\${word//$'\\n'/%0A}; ask+=\${word:-%}$'\\n'
  done
  [ -z "$reads" ] || IFS= read -r -d '' in
  ask+=$'\\n'$in
  exec 3<>/dev/http || exit
  printf '{"method":"POST","url":"${TENDRIL_ORIGIN}%s","length":%d}\\n%s' "$at" "$(printf %s "$ask" | wc -c)" "$ask" >&3
  read -r head <&3
  case $head in
    *'"status":200'*) read -r code said <&3; printf %b "$said" >&2; cat <&3; exit "$code";;
    *) echo "tendril: Nobody here answers it. Run the line with the connector, with tendril os exec, or in a terminal of a page that is open." >&2; exit 75;;
  esac`;

/** For a page whose OS has no program \`tendril\`: a function that a line begins with. Scripts that the line starts have it too. */
export const TENDRIL_FUNCTION = `tendril() (\n${BODY}\n)\nexport -f tendril\n`;
/** The program itself. */
export const TENDRIL_SCRIPT = `#!/bin/sh\n${BODY}\n`;

/** What the program asks: the words after `tendril`, and what it was given to read, if a `-` stands for that. */
export interface TendrilAsk {
  readonly words: readonly string[];
  readonly stdin: string | null;
}
export function readAsk(body: string): TendrilAsk {
  const end = body.startsWith('\n') ? 0 : body.indexOf('\n\n') + 1;
  const words = body.slice(0, end).split('\n').slice(0, -1).map(word => word === '%' ? '' : word.replace(/%(25|0A)/gu, (_, code) => code === '25' ? '%' : '\n'));
  return { words, stdin: words.some(word => word === '-' || /^--.*=-$/su.test(word)) ? body.slice(end + 1) : null };
}

/** What a command came to, as the program reads it. */
export function tendrilAnswer({ code, out, err }: { readonly code: number; readonly out: string; readonly err: string }): string {
  const said = err.replace(/[\\\s]/gu, c => `\\0${c.charCodeAt(0).toString(8).padStart(3, '0')}`);
  return `${code} ${said}\n${out}`;
}
