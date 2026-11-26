// Markdown -> sanitized HTML using Bun's built-in renderer. No dependencies.
const ALLOWED = new Set([
  "h1", "h2", "h3", "h4", "h5", "h6", "p", "br", "hr", "ul", "ol", "li", "strong", "em", "b", "i", "del", "s",
  "code", "pre", "blockquote", "a", "table", "thead", "tbody", "tr", "th", "td", "img", "input", "span", "div",
  "details", "summary", "sup", "sub", "kbd",
]);
const SAFE_URL = /^(https?:|mailto:|claude:|#|\/)/i;

function cleanAttrs(tag: string, attrs: string): string {
  const out: string[] = [];
  for (const m of attrs.matchAll(/([a-zA-Z-]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s"'>]+))?/g)) {
    const name = m[1].toLowerCase();
    let val = (m[2] ?? "").replace(/^["']|["']$/g, "");
    if (name === "class" || name === "align" || name === "colspan" || name === "rowspan") out.push(`${name}="${val.replace(/"/g, "")}"`);
    else if ((name === "href" && tag === "a") || (name === "src" && tag === "img")) {
      if (SAFE_URL.test(val.trim())) out.push(`${name}="${val.replace(/"/g, "%22")}"`);
    } else if (tag === "img" && (name === "alt" || name === "title")) out.push(`${name}="${val.replace(/"/g, "")}"`);
    else if (tag === "input" && (name === "type" || name === "checked" || name === "disabled")) out.push(m[2] ? `${name}="${val}"` : name);
  }
  if (tag === "a") out.push('target="_blank" rel="noopener"');
  if (tag === "input") out.push("disabled");
  return out.length ? " " + out.join(" ") : "";
}

export function renderMarkdown(src: string): string {
  const html = Bun.markdown.html(src ?? "", { tagFilter: true } as any);
  return html.replace(/<(\/?)([a-zA-Z0-9]+)([^>]*)>/g, (_all, slash, tag, attrs) => {
    const t = tag.toLowerCase();
    if (!ALLOWED.has(t)) return "";
    return slash ? `</${t}>` : `<${t}${cleanAttrs(t, attrs)}>`;
  });
}
