/** Unicode codepoint scope; distinct from UTF-16 selection offsets and weighted X length. */
export function codepointLength(text: string): number {
  let count = 0;
  for (let index = 0; index < text.length;) {
    index += text.codePointAt(index)! > 0xffff ? 2 : 1;
    count += 1;
  }
  return count;
}
