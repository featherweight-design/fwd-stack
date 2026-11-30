import { readdir, readFile } from 'node:fs/promises';
import ts from 'typescript';
import type { CopyString } from '../core/types.ts';
import { extractFills } from '../core/validate.ts';

export type WalkerConfig = {
  root: string; // copy root dir
  include: RegExp; // exported-object name pattern, host supplied
  keyPrefix?: string;
};

type Ctx = {
  sf: ts.SourceFile;
  file: string;
  base: string;
  exportName: string;
  out: CopyString[];
  seen: Set<string>;
};

function unwrap(node: ts.Expression): ts.Expression {
  let n = node;
  while (
    ts.isAsExpression(n) ||
    ts.isSatisfiesExpression(n) ||
    ts.isParenthesizedExpression(n) ||
    ts.isNonNullExpression(n) ||
    ts.isTypeAssertionExpression(n)
  ) {
    n = n.expression;
  }
  return n;
}

function emit(ctx: Ctx, path: string[], text: string, readOnlyReason?: string) {
  const esc = (p: string) => p.replaceAll('\\', '\\\\').replaceAll('.', '\\.');
  const key = `${ctx.base}:${ctx.exportName}${path.map((p) => `.${esc(p)}`).join('')}`;
  if (ctx.seen.has(key)) throw new Error(`Key collision: ${key}`);
  ctx.seen.add(key);
  const row: CopyString = {
    key,
    file: ctx.file,
    text,
    fills: readOnlyReason === undefined ? extractFills(text) : [],
    context: [ctx.exportName, ...path].join(' > '),
    readOnly: readOnlyReason !== undefined,
  };
  if (readOnlyReason !== undefined) row.readOnlyReason = readOnlyReason;
  ctx.out.push(row);
}

function propName(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text;
  if (ts.isNumericLiteral(name)) return name.text;
  return null;
}

function walk(ctx: Ctx, raw: ts.Expression, path: string[]) {
  const node = unwrap(raw);
  const ro = (reason: string) => emit(ctx, path, node.getText(ctx.sf), reason);

  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    emit(ctx, path, node.text);
  } else if (ts.isObjectLiteralExpression(node)) {
    const accessors = new Set<string>();
    node.properties.forEach((prop, i) => {
      if (ts.isGetAccessor(prop) || ts.isSetAccessor(prop)) {
        const name = propName(prop.name) ?? `[${i}]`;
        if (accessors.has(name)) return; // a get/set pair is one row
        accessors.add(name);
        emit(ctx, [...path, name], prop.getText(ctx.sf), 'accessor');
      } else if (ts.isPropertyAssignment(prop)) {
        const name = propName(prop.name);
        if (name === null) {
          emit(ctx, [...path, `[${i}]`], prop.getText(ctx.sf), 'computed key');
        } else {
          walk(ctx, prop.initializer, [...path, name]);
        }
      } else if (ts.isMethodDeclaration(prop)) {
        const name = propName(prop.name) ?? `[${i}]`;
        emit(ctx, [...path, name], prop.getText(ctx.sf), 'function');
      } else {
        // Shorthand property or spread.
        emit(ctx, [...path, `[${i}]`], prop.getText(ctx.sf), 'reference');
      }
    });
  } else if (ts.isArrayLiteralExpression(node)) {
    const nested = node.elements.some((e) => {
      const u = unwrap(e);
      return ts.isObjectLiteralExpression(u) || ts.isArrayLiteralExpression(u);
    });
    if (nested) ro('array of objects');
    else
      node.elements.forEach((el, i) => {
        if (ts.isOmittedExpression(el)) {
          // Array hole: skipped.
        } else if (ts.isSpreadElement(el)) {
          emit(ctx, [...path, String(i)], el.getText(ctx.sf), 'reference');
        } else {
          walk(ctx, el, [...path, String(i)]);
        }
      });
  } else if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    ro('function');
  } else if (ts.isTemplateExpression(node)) {
    ro('template with expressions');
  } else if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.PlusToken
  ) {
    ro('concatenation');
  } else if (
    ts.isIdentifier(node) &&
    node.text !== 'undefined' &&
    node.text !== 'NaN' &&
    node.text !== 'Infinity'
  ) {
    ro('reference');
  } else if (
    ts.isPropertyAccessExpression(node) ||
    ts.isElementAccessExpression(node)
  ) {
    ro('reference');
  } else if (
    ts.isNumericLiteral(node) ||
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword ||
    node.kind === ts.SyntaxKind.NullKeyword ||
    ts.isIdentifier(node) ||
    ts.isPrefixUnaryExpression(node)
  ) {
    // Non-string leaf: skipped.
  } else {
    ro('other');
  }
}

export async function walkCopy(config: WalkerConfig): Promise<CopyString[]> {
  const names = (await readdir(config.root, { recursive: true }))
    .map((n) => n.split('\\').join('/'))
    .filter((n) => /\.tsx?$/.test(n) && !n.endsWith('.d.ts'))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const include = new RegExp(
    config.include.source,
    config.include.flags.replace(/[gy]/g, ''),
  );
  const out: CopyString[] = [];
  const seen = new Set<string>();
  for (const file of names) {
    const source = await readFile(`${config.root}/${file}`, 'utf8');
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const base = `${config.keyPrefix ?? ''}${file.replace(/\.tsx?$/, '')}`;
    for (const stmt of sf.statements) {
      if (
        !ts.isVariableStatement(stmt) ||
        !stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
      ) {
        continue;
      }
      for (const decl of stmt.declarationList.declarations) {
        if (
          !(stmt.declarationList.flags & ts.NodeFlags.Const) ||
          !ts.isIdentifier(decl.name) ||
          !decl.initializer ||
          !include.test(decl.name.text)
        ) {
          continue;
        }
        const ctx: Ctx = {
          sf,
          file,
          base,
          exportName: decl.name.text,
          out,
          seen,
        };
        walk(ctx, decl.initializer, []);
      }
    }
  }
  return out;
}
