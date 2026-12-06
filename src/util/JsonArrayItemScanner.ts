/**
 * Collects the items of the array of a key (for example `"benchmarks": [{...}, {...}]`) from a JSON text which
 * arrives in chunks. Every character is scanned only once instead of parsing the whole text again for every chunk.
 * The items have to be objects.
 */
export class JsonArrayItemScanner {
  constructor(key: string) {
    this._quotedKey = JSON.stringify(key);
  }

  private readonly _quotedKey: string;
  private _buffer = ''; // the part which might contain unfinished items
  private _scanPos = 0; // `_buffer` has been scanned until this
  private _keyFound = false;
  private _arrayStarted = false;
  private _arrayEnded = false;
  private _depth = 0;
  private _inString = false;
  private _escaped = false;
  private _itemStart = 0;

  /** @returns the text of the items which have been completed by this chunk */
  write(chunk: string): string[] {
    const items: string[] = [];
    if (this._arrayEnded) return items;

    this._buffer += chunk;

    if (!this._keyFound) {
      const keyIndex = this._buffer.indexOf(this._quotedKey);
      if (keyIndex === -1) return items;
      this._keyFound = true;
      this._buffer = this._buffer.substring(keyIndex + this._quotedKey.length);
      this._scanPos = 0;
    }

    const buf = this._buffer;
    let consumed = 0;

    for (let i = this._scanPos; i < buf.length && !this._arrayEnded; ++i) {
      const c = buf[i];
      if (this._inString) {
        if (this._escaped) this._escaped = false;
        else if (c === '\\') this._escaped = true;
        else if (c === '"') this._inString = false;
      } else if (!this._arrayStarted) {
        if (c === '[') {
          this._arrayStarted = true;
          consumed = i + 1;
        }
      } else if (c === '"') {
        this._inString = true;
      } else if (c === '{') {
        if (this._depth++ === 0) this._itemStart = i;
      } else if (c === '}') {
        if (--this._depth === 0) {
          items.push(buf.substring(this._itemStart, i + 1));
          consumed = i + 1;
        }
      } else if (c === ']' && this._depth === 0) {
        this._arrayEnded = true;
        consumed = i + 1;
      }
    }

    this._buffer = buf.substring(consumed);
    this._scanPos = buf.length - consumed;
    this._itemStart -= consumed; // it matters only while an item is unfinished, then `consumed <= _itemStart`

    return items;
  }
}
