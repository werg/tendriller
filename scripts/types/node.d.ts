// Node behaviour its own types leave out.
interface JSON {
  /** Node reads a Buffer as UTF-8 text, as `JSON.parse(await readFile(path))` relies on. */
  parse(text: Uint8Array, reviver?: (this: unknown, key: string, value: unknown) => unknown): unknown;
}
