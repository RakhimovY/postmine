

export function stripAiTypography(s: string): string {
  const curlySingle = String.fromCharCode(0x2018, 0x2019);
  const curlyDouble = String.fromCharCode(0x201c, 0x201d);
  const dashClass = "[" + String.fromCharCode(0x2014, 0x2013) + "]";
  return String(s)
    .replace(new RegExp("[" + curlySingle + "]", "g"), "'")
    .replace(new RegExp("[" + curlyDouble + "]", "g"), '"')
    // Doubled-hyphen AI-tell, SPACED form only -> colon (a clause break, never a
    // comma). A tight "--flag" / a "---" rule stay intact (real hyphen syntax).
    .replace(/[ \t]+--[ \t]+/g, ": ")
    // Long dashes (em / en), every language: a SPACED dash -> colon; a TIGHT dash
    // (a compound/range the model mis-wrote) -> a normal hyphen.
    .replace(new RegExp("[ \\t]*" + dashClass + "[ \\t]*", "gu"), (m) => (/[ \t]/.test(m) ? ": " : "-"));
}
