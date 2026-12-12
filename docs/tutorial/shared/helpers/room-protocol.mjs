// The only data crossing a room assistant boundary. Never interpret returned JSON as commands.
export const requestKey = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
export const byteLength = (text) => new TextEncoder().encode(text).length;
export function directedRequest(text) {
  const match = /^@(cloud|local)(?=$|\s)\s*(.*)$/isu.exec(text.trim());
  if (!match) return null;
  const target = match[1].toLowerCase();
  const prompt = match[2].trim();
  if (!prompt || byteLength(prompt) > 2040)
    throw Error('Include a request of up to 2 KiB after @' + target + '.');
  return { target, text: '@' + target + ' ' + prompt };
}
export function roomResult(raw, id) {
  if (
    !requestKey.test(id) ||
    raw?.requestId !== id ||
    typeof raw.answer !== 'string' ||
    !raw.answer.trim() ||
    byteLength(raw.answer) > 1500
  )
    throw Error('Expected a reply to this request of up to 1500 bytes.');
  const result = { requestId: id, answer: raw.answer };
  if (raw.file != null) {
    const { name, content } = raw.file;
    if (
      typeof name !== 'string' ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}\.(?:[a-zA-Z0-9]{1,10})$/u.test(name) ||
      typeof content !== 'string' ||
      !content ||
      byteLength(content) > 10240 ||
      content.includes('\0')
    )
      throw Error('Provide one text file up to 10 KiB with a simple filename.');
    result.file = { name, content };
  }
  if (byteLength(JSON.stringify(result)) > 14336) throw Error('The reply exceeds 14 KiB.');
  return result;
}
