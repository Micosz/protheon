/**
 * Finds words in text nodes that follow each other, so a match may begin in one node and end in another.
 * Gives [[node, offset], [node, offset]] for the start and the end of each match.
 */
export function findText(texts, query) {
  const words = query.trim().split(/\s+/).map((word) => word.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'));
  if (!words[0]) return [];
  const place = (at, isEnd) => {
    let node = 0;
    // A place between two nodes belongs to the one that holds the letter.
    while (isEnd ? at > texts[node].length : at >= texts[node].length) at -= texts[node++].length;
    return [node, at];
  };
  // A regular expression, because lower case can be longer than the text it came from.
  return [...texts.join('').matchAll(new RegExp(words.join('\\s+'), 'giu'))]
    .map((match) => [place(match.index, false), place(match.index + match[0].length, true)]);
}
