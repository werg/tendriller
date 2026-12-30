// `tendril` in a page's own shell: in a script, a loop, `$(…)` or a terminal. The program there only asks, at an address
// that exists nowhere (`/dev/http`), and whoever runs the shell answers, with the rights of the person who typed the
// line (contract/tendril-commands.ts has the commands).

export const TENDRIL_ORIGIN = 'https://tendril.internal';

/** The program (session/os-tendril-package.ts): pure POSIX `#!/bin/sh` with NUL-safe stdin streaming. */
export const TENDRIL_SCRIPT = `#!/bin/sh
nl='
'
at= ask= reads= tmp=
for word; do
  case $word in -|--*=-) reads=1;; esac
  case $word in ''|*[!a-z-]*|-*) ;; *) [ $((\${#at} + \${#word})) -gt 40 ] || at="$at/$word";; esac
  case $word in
    *%*|*"$nl"*)
      s=$word; o=
      while :; do case $s in *%*) o="$o\${s%%%*}%25"; s=\${s#*%};; *) break;; esac; done
      s="$o$s"; o=
      while :; do case $s in *"$nl"*) o="$o\${s%%"$nl"*}%0A"; s=\${s#*"$nl"};; *) break;; esac; done
      word="$o$s"
      ;;
  esac
  ask="$ask\${word:-%}$nl"
done
ask="$ask$nl"
len=$(printf %s "$ask" | wc -c)
if [ -n "$reads" ]; then
  i=0
  tmp="/tmp/.tendril-$$-$i"
  while ! (set -C; : > "$tmp") 2>/dev/null; do i=$((i + 1)); tmp="/tmp/.tendril-$$-$i"; done
  cat > "$tmp"
  in_len=$(wc -c < "$tmp")
  len=$((len + in_len))
else
  len=$((len + 0))
fi
exec 3<>/dev/http || { [ -z "$tmp" ] || rm -f "$tmp"; exit; }
printf '{"method":"POST","url":"${TENDRIL_ORIGIN}%s","length":%d}\\n%s' "$at" "$len" "$ask" >&3
if [ -n "$tmp" ]; then
  cat "$tmp" >&3
  rm -f "$tmp"
fi
IFS= read -r head <&3
case $head in
  *'"status":200'*) IFS=' ' read -r code said <&3; printf -- %b "$said" >&2; cat <&3; exit "$code";;
  *) echo "tendril: Nobody here answers it. Run the line with the connector, with tendril os exec, or in a terminal of a page that is open." >&2; exit 75;;
esac
`;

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

/** What a command came to, as the program reads it. Only ASCII control/whitespace/backslash are octal-escaped so UTF-8 stays intact. */
export function tendrilAnswer({ code, out, err }: { readonly code: number; readonly out: string; readonly err: string }): string {
  const said = err.replace(/[\\\x00-\x20\x7f]/gu, c => `\\0${c.charCodeAt(0).toString(8).padStart(3, '0')}`);
  return `${code} ${said}\n${out}`;
}
