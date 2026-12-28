/** Agent text is untrusted: it becomes text nodes only, never HTML. */
export function renderText(text, doc) {
  return text.split(/^```[^\n]*\n([\s\S]*?)(?:^```[ \t]*$\n?|(?![\s\S]))/m).flatMap((part, i) => {
    const content = i % 2 ? part.replace(/\n$/, '') : part.trim();
    if (!content) return [];
    const element = doc.createElement(i % 2 ? 'pre' : 'p');
    element.textContent = content;
    return [element];
  });
}
