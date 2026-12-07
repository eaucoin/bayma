import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

// V8 holds a script's source in the heap one byte a character while every
// character of it is Latin-1, U+0000 to U+00FF, and two bytes a character,
// the whole of it, once one is not. The bundle's main chunk is over a million
// characters, which a few dashes and ellipses in its strings would double in
// the heap of every server for as long as it runs. Each such character is
// written instead as what means the same where it stands: an escape in a
// string, an untagged template or an identifier, a plain space or line break
// between tokens, an escape's letters in a comment, where they are only text.
// In a tagged template, whose tag may read its raw strings, and in a regular
// expression, whose source may be read as text, an escape would not mean the
// same: one there is kept, and named.

/** How a token holds the characters it is written with. */
type Holder =
  | "string"
  | "template"
  | "identifier"
  | "tagged template"
  | "regular expression";

/** A character above U+00FF that no escape would leave meaning the same. */
export interface KeptCharacter {
  readonly line: number;
  readonly character: string;
  readonly within: Holder;
}

const ABOVE_LATIN1 = /[^\u0000-\u00ff]/gu;

/** JavaScript's line terminators above Latin-1: LINE and PARAGRAPH SEPARATOR. */
const LINE_TERMINATORS = new Set([0x2028, 0x2029]);

function unicodeEscape(codeUnit: number): string {
  return `\\u${codeUnit.toString(16).padStart(4, "0")}`;
}

/**
 * A string's or template's token, `text`, each character above Latin-1 an
 * escape of it: one escaped needlessly, `\` before it, an escape too, and a
 * line continuation, `\` before a line terminator, nothing, as it adds
 * nothing to the value.
 */
function escapedLiteral(text: string): string {
  let escaped = "";
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index);
    if (text[index] === "\\") {
      const next = text.charCodeAt(index + 1);
      if (next > 0xff) {
        if (!LINE_TERMINATORS.has(next)) escaped += unicodeEscape(next);
      } else {
        escaped += text.slice(index, index + 2);
      }
      index++;
    } else {
      escaped += unit > 0xff ? unicodeEscape(unit) : text[index];
    }
  }
  return escaped;
}

/** An identifier's token, `text`, each code point above Latin-1 an escape. */
function escapedIdentifier(text: string): string {
  return text.replace(ABOVE_LATIN1, (character) => {
    const point = character.codePointAt(0)!;
    return point > 0xffff ? `\\u{${point.toString(16)}}` : unicodeEscape(point);
  });
}

/** What a character above Latin-1 between tokens, in no token, stands for. */
function betweenTokens(character: string): string {
  if (LINE_TERMINATORS.has(character.charCodeAt(0))) return "\n";
  // Any other whitespace, U+FEFF among it, is a space; what is not
  // whitespace there is in a comment, and an escape's letters say it.
  return /^\s$/u.test(character)
    ? " "
    : character
        .split("")
        .map((unit) => unicodeEscape(unit.charCodeAt(0)))
        .join("");
}

function holderOf(node: ts.Node): Holder | undefined {
  if (ts.isStringLiteral(node)) return "string";
  if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node))
    return "identifier";
  if (ts.isRegularExpressionLiteral(node)) return "regular expression";
  const template = ts.isNoSubstitutionTemplateLiteral(node)
    ? node
    : ts.isTemplateHead(node)
      ? node.parent
      : ts.isTemplateMiddle(node) || ts.isTemplateTail(node)
        ? node.parent.parent
        : undefined;
  if (template === undefined) return undefined;
  return ts.isTaggedTemplateExpression(template.parent)
    ? "tagged template"
    : "template";
}

/**
 * The JavaScript module `source` with each character above U+00FF written as
 * what means the same where it stands, and those kept, where nothing would.
 */
export function oneByteSource(
  source: string,
  fileName: string,
): { readonly source: string; readonly kept: readonly KeptCharacter[] } {
  const above = [...source.matchAll(ABOVE_LATIN1)];
  if (above.length === 0) return { source, kept: [] };
  const file = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  // The tokens that hold such a character, in order: tokens do not nest.
  const tokens: { start: number; end: number; holder: Holder }[] = [];
  const holds = (start: number, end: number) =>
    above.some(({ index }) => index >= start && index < end);
  const visit = (node: ts.Node): void => {
    if (!holds(node.getFullStart(), node.end)) return;
    const holder = holderOf(node);
    if (holder !== undefined) {
      const start = node.getStart(file);
      if (holds(start, node.end)) tokens.push({ start, end: node.end, holder });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  let written = "";
  let from = 0;
  const kept: KeptCharacter[] = [];
  for (const { index, 0: character } of above) {
    if (index < from) continue;
    const token = tokens.find(
      ({ start, end }) => index >= start && index < end,
    );
    if (token === undefined) {
      written += source.slice(from, index) + betweenTokens(character);
      from = index + character.length;
      continue;
    }
    const text = source.slice(token.start, token.end);
    if (token.holder === "string" || token.holder === "template") {
      written += source.slice(from, token.start) + escapedLiteral(text);
    } else if (token.holder === "identifier") {
      written += source.slice(from, token.start) + escapedIdentifier(text);
    } else {
      for (const held of text.matchAll(ABOVE_LATIN1))
        kept.push({
          line:
            file.getLineAndCharacterOfPosition(token.start + held.index).line +
            1,
          character: held[0],
          within: token.holder,
        });
      written += source.slice(from, token.end);
    }
    from = token.end;
  }
  return { source: written + source.slice(from), kept };
}

/**
 * Writes each module of the bundle in `bundleDir` with every character above
 * U+00FF as what means the same where it stands; throws, naming each, if one
 * is where nothing would.
 */
export function writeBundleOneByte(bundleDir: string): void {
  const kept: string[] = [];
  for (const name of readdirSync(bundleDir).filter((file) =>
    file.endsWith(".js"),
  )) {
    const path = join(bundleDir, name);
    const source = readFileSync(path, "utf8");
    const written = oneByteSource(source, path);
    for (const { line, character, within } of written.kept)
      kept.push(
        `${path}:${line} holds ${character} (U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}) in a ${within}`,
      );
    if (written.source !== source) writeFileSync(path, written.source);
  }
  if (kept.length > 0)
    throw new Error(
      `the bundle holds characters above U+00FF that no escape would leave meaning the same, which would have V8 hold its source two bytes a character: ${kept.join("; ")}`,
    );
}
