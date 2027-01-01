// The statements of a SQL file. A `;` ends one unless it stands in a string, a quoted name or a comment, or inside
// the body of a trigger, which ends at `; END;` (the rule of SQLite's own shell, sqlite3_complete).

/** Strings, quoted names and comments, a word, or any other character. */
const TOKEN = /'(?:[^']|'')*'?|"(?:[^"]|"")*"?|`(?:[^`]|``)*`?|\[[^\]]*\]?|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|[\p{L}_$][\p{L}\p{N}_$]*|\s+|[\s\S]/gu;
const TRIGGER = /^CREATE (?:TEMP |TEMPORARY )?TRIGGER$/u;

export function sqlStatements(text: string): string[] {
  const statements: string[] = [];
  let start = 0, head: string[] = [], before = '', last = '';
  const end = (at: number) => {
    if (head.length > 0) statements.push(text.slice(start, at).trim());
    head = []; before = ''; last = '';
  };
  for (const { 0: token, index } of text.matchAll(TOKEN)) {
    if (/^(?:\s|--|\/\*)/u.test(token)) continue;
    if (token === ';') {
      const trigger = [2, 3].some(words => TRIGGER.test(head.slice(0, words).join(' ')));
      if (!trigger || (before === ';' && last === 'END')) {
        end(index);
        start = index + 1;
        continue;
      }
    }
    if (head.length < 3) head.push(token.toUpperCase());
    before = last;
    last = token.toUpperCase();
  }
  end(text.length);
  return statements;
}
