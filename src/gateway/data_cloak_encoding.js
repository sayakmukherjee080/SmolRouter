// Encoding and homoglyph helpers for the strict data-cloak decode pass.

// Decodes numeric and common named HTML entities for strict detection.
export function decodeEntities(value) {
  const codePoint = (code) => {
    try {
      return String.fromCodePoint(code);
    } catch {
      return null;
    }
  };
  return value
    .replace(/&#x([0-9a-f]+);/gi, (match, hex) => {
      const code = Number.parseInt(hex, 16);
      return codePoint(code) ?? match;
    })
    .replace(/&#(\d+);/g, (match, decimal) => {
      const code = Number.parseInt(decimal, 10);
      return codePoint(code) ?? match;
    })
    .replace(/&commat;/gi, '@')
    .replace(/&period;/gi, '.')
    .replace(/&plus;/gi, '+');
}

const HOMOGLYPHS = new Map(Object.entries({
  '\u0430': 'a', '\u0435': 'e', '\u043E': 'o', '\u0440': 'p', '\u0441': 'c', '\u0443': 'y',
  '\u0445': 'x', '\u0456': 'i', '\u0455': 's', '\u04CF': 'l', '\u0501': 'd', '\u04BB': 'h',
  '\u0458': 'j', '\u051B': 'q', '\u051D': 'w', '\u0261': 'g', '\u0269': 'i', '\u028F': 'y',
  '\u0251': 'a', '\u025B': 'e', '\u03B1': 'a', '\u03BF': 'o', '\u03C1': 'p', '\u03BD': 'v',
  '\u0410': 'A', '\u0415': 'E', '\u041E': 'O', '\u0420': 'P', '\u0421': 'C', '\u0423': 'Y',
  '\u0425': 'X', '\u0406': 'I', '\u0405': 'S', '\u04D8': 'A', '\u04BA': 'H', '\u0408': 'J',
}));

// Folds common Cyrillic and Greek homoglyphs to Latin for strict detection.
export function foldHomoglyphs(value) {
  let output = '';
  let changed = false;
  for (const char of value) {
    const mapped = HOMOGLYPHS.get(char);
    if (mapped === undefined) output += char;
    else {
      output += mapped;
      changed = true;
    }
  }
  return changed ? output : value;
}
