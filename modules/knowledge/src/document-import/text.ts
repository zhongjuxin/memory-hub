import { LIMITS, requireBound, type TextUnit } from "./contract.js";
export function entities(text: string, xml = false): string {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return text.replace(/&([^;\s<&]{1,32});/g, (whole, name: string) => {
    if (name.startsWith("#")) {
      const hex = name.startsWith("#x"), digits = name.slice(hex ? 2 : 1);
      requireBound((hex ? /^[0-9a-f]+$/i : /^\d+$/).test(digits), "ENTITY_INVALID");
      const n = Number.parseInt(digits, hex ? 16 : 10);
      requireBound(n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) && (n >= 32 || [9, 10, 13].includes(n)), "ENTITY_INVALID");
      return String.fromCodePoint(n);
    }
    requireBound(!xml || Object.hasOwn(named, name) && name !== "nbsp", "XML_ENTITY_REJECTED");
    return named[name] ?? whole;
  });
}
export interface XmlToken { name: string; closing: boolean; self: boolean; attrs: Record<string, string>; text?: string }
/** Restricted XML 1.0 reader: balanced tags, bounded depth/events, no DTD/entities/network. */
export function scanXml(xml: string, visit: (token: XmlToken) => void): void {
  requireBound(!/<!DOCTYPE|<!ENTITY/i.test(xml), "DTD_XXE_REJECTED");
  requireBound(!/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(xml), "XML_CONTROL_CHARACTER");
  const stack: string[] = []; let p = 0, nodes = 0, roots = 0;
  while (p < xml.length) {
    requireBound(++nodes <= LIMITS.nodes, "MARKUP_NODE_LIMIT", 413);
    if (xml[p] !== "<") {
      const end = xml.indexOf("<", p), stop = end < 0 ? xml.length : end, raw = xml.slice(p, stop);
      requireBound(!/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);)/.test(raw), "XML_ENTITY_REJECTED");
      const text = entities(raw, true); requireBound(stack.length || !text.trim(), "XML_TEXT_OUTSIDE_ROOT");
      visit({ name: "", closing: false, self: false, attrs: {}, text }); p = stop; continue;
    }
    if (xml.startsWith("<!--", p)) { const end = xml.indexOf("-->", p + 4); requireBound(end >= 0 && !xml.slice(p + 4, end).includes("--"), "XML_COMMENT_INVALID"); p = end + 3; continue; }
    if (xml.startsWith("<?", p)) { const end = xml.indexOf("?>", p + 2); requireBound(end >= 0 && p < 4 && /^<\?xml\s/.test(xml.slice(p)), "XML_PI_REJECTED"); p = end + 2; continue; }
    if (xml.startsWith("<![CDATA[", p)) { const end = xml.indexOf("]]>", p + 9); requireBound(end >= 0 && stack.length, "XML_CDATA_INVALID"); visit({ name: "", closing: false, self: false, attrs: {}, text: xml.slice(p + 9, end) }); p = end + 3; continue; }
    const m = /^<(\/)?([A-Za-z_][\w.:-]*)([^<>]*?)>/.exec(xml.slice(p)); requireBound(m, "XML_TAG_INVALID");
    const closing = Boolean(m[1]), name = m[2], self = /\/$/.test(m[3]);
    let rest = self ? m[3].slice(0, -1) : m[3]; const attrs: Record<string, string> = Object.create(null);
    if (closing) requireBound(!rest.trim() && !self && stack.pop() === name, "XML_UNBALANCED");
    else {
      while (rest.trim()) {
        const a = /^\s+([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/.exec(rest);
        requireBound(a && !Object.hasOwn(attrs, a[1]), "XML_ATTRIBUTE_INVALID");
        attrs[a[1]] = entities(a[2] ?? a[3], true); rest = rest.slice(a[0].length);
      }
      if (!stack.length) requireBound(++roots === 1, "XML_MULTIPLE_ROOTS");
      if (!self) stack.push(name); requireBound(stack.length <= LIMITS.depth, "MARKUP_DEPTH_LIMIT", 413);
    }
    visit({ name, closing, self, attrs }); p += m[0].length;
  }
  requireBound(stack.length === 0 && roots === 1, "XML_UNBALANCED");
}
export function docxParagraphs(xml: string, part: string): TextUnit[] {
  const units: TextUnit[] = []; let text = "", paragraph = 0, inParagraph = false, inText = false, hidden = 0;
  scanXml(xml, t => {
    const n = t.name.split(":").pop();
    if (t.text !== undefined) { if (inParagraph && inText && !hidden) text += t.text; return; }
    if (["del", "instrText"].includes(n!)) { hidden += t.closing ? -1 : t.self ? 0 : 1; return; }
    if (n === "p") {
      if (!t.closing) { requireBound(!inParagraph, "DOCX_PARAGRAPH_NESTED"); inParagraph = true; text = ""; paragraph++; }
      if (t.closing || t.self) { if (text.trim()) units.push({ text, locator: { paragraph, part } }); inParagraph = false; }
    }
    if (n === "t") inText = !t.closing && !t.self;
    if (inParagraph && !hidden && !t.closing && ["tab", "br", "cr"].includes(n!)) text += n === "tab" ? "\t" : "\n";
    requireBound(units.length <= LIMITS.units && text.length <= LIMITS.outputBytes, "OUTPUT_LIMIT", 413);
  });
  return units;
}
/** HTML is converted to plain text, NEVER rendered or fetched. Raw executable/inert blocks are discarded. */
export function htmlText(html: string): TextUnit[] {
  requireBound(!/<!ENTITY|<!DOCTYPE\s+(?!html\s*>)/i.test(html), "DTD_XXE_REJECTED");
  const blocked = new Set(["script", "style", "iframe", "object", "embed", "template", "svg", "math", "noscript", "head"]);
  const blocks = new Set(["p", "div", "section", "article", "li", "h1", "h2", "h3", "h4", "h5", "h6", "pre", "blockquote", "tr", "table"]);
  const units: TextUnit[] = []; let text = "", p = 0, nodes = 0, row = 0, paragraph = 0, cells = 0;
  const flush = () => { const s = text.replace(/[ \t]+\n/g, "\n").trim(); if (s) units.push({ text: s, locator: row ? { row, paragraph: ++paragraph } : { paragraph: ++paragraph } }); text = ""; requireBound(units.length <= LIMITS.units, "OUTPUT_LIMIT", 413); };
  while (p < html.length) {
    requireBound(++nodes <= LIMITS.nodes, "MARKUP_NODE_LIMIT", 413);
    if (html.startsWith("<!--", p)) { const end = html.indexOf("-->", p + 4); if (end < 0) break; p = end + 3; continue; }
    if (html[p] !== "<") { const next = html.indexOf("<", p), end = next < 0 ? html.length : next; text += entities(html.slice(p, end)); p = end; requireBound(text.length <= LIMITS.outputBytes, "OUTPUT_LIMIT", 413); continue; }
    if (/^<!doctype\s+html\s*>/i.test(html.slice(p))) { p += /^<!doctype\s+html\s*>/i.exec(html.slice(p))![0].length; continue; }
    // Quote-aware tags: '>' in attributes must not expose script content.
    let end = p + 1, quote = "";
    for (; end < html.length; end++) { const ch = html[end]; if (quote) { if (ch === quote) quote = ""; } else if (ch === '"' || ch === "'") quote = ch; else if (ch === ">") break; }
    if (end >= html.length) break;
    const tag = /^<\s*(\/)?\s*([a-zA-Z][\w:-]*)/.exec(html.slice(p, end + 1)); p = end + 1;
    if (!tag) continue;
    const closing = Boolean(tag[1]), name = tag[2].toLowerCase();
    if (!closing && blocked.has(name)) {
      const close = new RegExp(`<\\/\\s*${name}\\s*>`, "ig"); close.lastIndex = p;
      const match = close.exec(html); p = match ? close.lastIndex : html.length; continue;
    }
    if (blocks.has(name)) { flush(); if (name === "tr" && !closing) { row++; cells = 0; } }
    if ((name === "td" || name === "th") && !closing && cells++ > 0) text += "\t";
    if (name === "br") text += "\n";
  }
  flush(); return units;
}
export function delimitedText(text: string, delimiter: "," | "\t"): TextUnit[] {
  const units: TextUnit[] = []; let cells: string[] = [], cell = "", quoted = false, closed = false, row = 1, width = 0;
  const pushCell = () => { cells.push(cell); cell = ""; closed = false; requireBound(cells.length <= 1024, "TABLE_COLUMN_LIMIT", 413); };
  const pushRow = () => { pushCell(); if (!width) width = cells.length; requireBound(cells.length === width, "TABLE_RAGGED_ROW"); units.push({ text: cells.join("\t"), locator: { row: row++ } }); cells = []; requireBound(units.length <= LIMITS.units, "OUTPUT_LIMIT", 413); };
  for (let p = 0; p < text.length; p++) {
    const ch = text[p];
    if (quoted) { if (ch === '"') { if (text[p + 1] === '"') { cell += '"'; p++; } else { quoted = false; closed = true; } } else cell += ch; }
    else if (ch === '"') { requireBound(!cell && !closed, "TABLE_QUOTE_INVALID"); quoted = true; }
    else if (ch === delimiter) pushCell();
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[p + 1] === "\n") p++; pushRow(); }
    else { requireBound(!closed, "TABLE_QUOTE_INVALID"); cell += ch; }
  }
  requireBound(!quoted, "TABLE_UNCLOSED_QUOTE");
  if (cell || cells.length || closed) pushRow(); return units;
}
