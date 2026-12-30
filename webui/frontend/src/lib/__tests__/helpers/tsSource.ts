/**
 * Structural reads of TS/TSX source, so a test can name a property instead of
 * copying a line of source text.
 *
 * Why this exists
 * ---------------
 * The rotted family in this repo asserts on substrings of a file:
 * `expect(tsx).toContain('aria-label="Edit agent"')`,
 * `assert "${path} — branch: ${branch}" in src`. Both had to be rewritten, and
 * neither was a behaviour change:
 *
 *   - the navbar pencil's accessible name stopped being a literal in the TSX.
 *     It became `aria-label={pillEdit.label}`, resolved by `agentPillChrome`,
 *     so the string survived in the codebase and the needle stopped matching.
 *   - the navbar subtitle stopped being one template literal. It was decomposed
 *     into `formatWorkspaceIdentityFull()` + `formatBranchSuffix()` joined by
 *     `BADGE_LABEL_SEPARATOR`, so the *composed* output was unchanged and the
 *     copied template literal stopped existing.
 *
 * Both tests had been called "pre-existing" for hours instead of being repaired,
 * because the shape of the assertion — a needle over a file — is what makes an
 * unrelated refactor look like a regression.
 *
 * What these reads guarantee
 * --------------------------
 * * Comments and string literals are not attributes, so prose about a class
 *   name or an `aria-label` can no longer satisfy a pin.
 * * Attribute lookup is BY NAME, so the order attributes are written in, the
 *   line they wrap onto, and the quote style are all invisible to a caller.
 * * A class list is split on whitespace, so `os-app-viewport` is asked about as
 *   one class rather than as a substring of a class string.
 *
 * The known limit, stated rather than hidden: an attribute whose value is an
 * EXPRESSION has no literal, so `classes` is empty for it and
 * `attribute(name).source` carries the expression text instead. A caller that
 * needs the value of such an attribute must reason about the expression — this
 * helper will not evaluate it, and pretending to would be the same class of lie
 * a substring pin tells.
 */

import { readFileSync } from 'node:fs'
import ts from 'typescript'

/** One attribute as written on a JSX element. */
export interface JsxAttribute {
  /** The value when the attribute is a plain string literal; otherwise undefined. */
  literal?: string
  /** The initializer as written, without the attribute name (`"a b"` or `{expr}`). */
  source: string
}

export interface JsxElement {
  tag: string
  /** Attribute name -> read. JSX forbids duplicate attribute names, so a map is exact. */
  attributes: Map<string, JsxAttribute>
  /**
   * The literal `className`, whitespace-split. Empty when `className` is an
   * expression — see the module docstring; that is reported, not guessed at.
   */
  classes: string[]
  attribute(name: string): JsxAttribute | undefined
}

/** A parsed source file plus the text it was parsed from. */
export interface ParsedTsx {
  path: string
  source: string
  sourceFile: ts.SourceFile
}

const scriptKindFor = (filePath: string): ts.ScriptKind =>
  filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS

/** Parse a `.ts`/`.tsx` file with the same compiler the build uses. */
export function parseTsx(filePath: string, text?: string): ParsedTsx {
  const source = text ?? readFileSync(filePath, 'utf8')
  return {
    path: filePath,
    source,
    sourceFile: ts.createSourceFile(
      filePath,
      source,
      ts.ScriptTarget.Latest,
      /* setParentNodes */ true,
      scriptKindFor(filePath),
    ),
  }
}

function attributeRead(node: ts.JsxAttribute): JsxAttribute {
  if (node.initializer === undefined) return { source: '' }
  if (ts.isStringLiteral(node.initializer)) return { literal: node.initializer.text, source: node.initializer.getText() }
  if (ts.isJsxExpression(node.initializer)) {
    return {
      source: node.initializer.getText(),
      literal: node.initializer.expression && ts.isStringLiteral(node.initializer.expression)
        ? node.initializer.expression.text
        : undefined,
    }
  }
  return { source: node.initializer.getText() }
}

function toElement(node: ts.JsxOpeningElement | ts.JsxSelfClosingElement): JsxElement {
  const attributes = new Map<string, JsxAttribute>()
  for (const property of node.attributes.properties) {
    if (!ts.isJsxAttribute(property)) continue
    // `aria-label` is a valid JSX attribute name; the parser normalises the
    // hyphen but keeps it, so `property.name.getText()` is the written name.
    attributes.set(property.name.getText(), attributeRead(property))
  }
  const className = attributes.get('className')?.literal
  return {
    tag: node.tagName.getText(),
    attributes,
    classes: className ? className.split(/\s+/).filter(Boolean) : [],
    attribute: (name) => attributes.get(name),
  }
}

/** Every JSX element in the file, in source order, including children. */
export function jsxElements(filePath: string, text?: string): JsxElement[] {
  const { sourceFile } = parseTsx(filePath, text)
  const out: JsxElement[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      out.push(toElement(node))
      // Do not descend into the attribute expressions: a `{...}` may itself
      // contain JSX, and those elements belong to another scope.
      for (const property of node.attributes.properties) ts.forEachChild(property, visit)
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return out
}

/**
 * The value of an exported `const` declared as a string literal, e.g.
 * `export const BADGE_LABEL_SEPARATOR = ' — '` -> `' — '`.
 *
 * Reading the VALUE is the point. A caller that needs to know what the module
 * joins with should ask the module, not copy the template literal that uses it.
 * Returns undefined when the name is absent or not a string literal, so a caller
 * that expected one fails on `undefined` rather than on a coincidence.
 */
export function exportedString(filePath: string, name: string, text?: string): string | undefined {
  const { sourceFile } = parseTsx(filePath, text)
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue
    const exported = statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    if (!exported) continue
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || declaration.name.text !== name) continue
      const init = declaration.initializer
      if (init && ts.isStringLiteral(init)) return init.text
      return undefined
    }
  }
  return undefined
}

/** The body text of a named top-level function, declaration or `const fn = () => {}`. */
export function functionBody(filePath: string, name: string, text?: string): string | undefined {
  const { sourceFile } = parseTsx(filePath, text)
  for (const statement of sourceFile.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) {
      return statement.body?.getText() ?? undefined
    }
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name) || declaration.name.text !== name) continue
        const init = declaration.initializer
        if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
          return init.body.getText()
        }
      }
    }
  }
  return undefined
}