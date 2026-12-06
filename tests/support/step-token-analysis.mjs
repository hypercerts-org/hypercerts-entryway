import ts from "typescript6";
import { isStepToken } from "./outgoing-moover-preflight.mjs";

// Static-analysis helpers the native tests share when they read a source file
// as a syntax tree to prove that every await sits behind a static step token.

export function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

const isStatementList = (node) =>
  ts.isBlock(node) || ts.isSourceFile(node) || ts.isCaseClause(node);

// The statement that holds `node`, directly inside a block.
export function enclosingStatement(node) {
  let current = node;
  while (current.parent && !isStatementList(current.parent))
    current = current.parent;
  return current;
}

// `step("<token>");` with a token of the fixed grammar.
export const isStepCall = (statement) => {
  if (!ts.isExpressionStatement(statement)) return false;
  const call = statement.expression;
  return (
    ts.isCallExpression(call) &&
    ts.isIdentifier(call.expression) &&
    call.expression.text === "step" &&
    call.arguments.length === 1 &&
    ts.isStringLiteral(call.arguments[0]) &&
    isStepToken(call.arguments[0].text)
  );
};
