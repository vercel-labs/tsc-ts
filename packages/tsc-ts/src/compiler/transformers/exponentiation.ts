// Lowers `**` and `**=` to `Math.pow` (ES2016).
import {
  BinaryExpression,
  ElementAccessExpression,
  type Node,
  ParenthesizedExpression,
  PartiallyEmittedExpression,
  PropertyAccessExpression,
} from '../ast.js';
import type { EmitContext } from '../printer/emit-context.js';
import { SyntaxKind } from '../syntax-kind.js';
import { SubtreeFacts, type SyntaxFacts } from './syntax-facts.js';
import { Transformer } from './transformer.js';

/** Parenthesized and partially emitted wrappers around an expression. */
function skipOuterExpressions(node: Node): Node {
  for (;;) {
    if (node instanceof ParenthesizedExpression) node = node.expression;
    else if (node instanceof PartiallyEmittedExpression) node = node.expression;
    else return node;
  }
}

export class ExponentiationTransformer extends Transformer {
  readonly facts: SyntaxFacts;

  constructor(context: EmitContext, facts: SyntaxFacts) {
    super(context);
    this.facts = facts;
  }

  visit(node: Node): Node | undefined {
    if (!this.facts.has(node, SubtreeFacts.ContainsExponentiationOperator)) return node;
    if (node instanceof BinaryExpression) {
      const operator = node.operatorToken.kind;
      if (operator === SyntaxKind.AsteriskAsteriskEqualsToken) return this.visitAssignment(node as BinaryExpression);
      if (operator === SyntaxKind.AsteriskAsteriskToken) {
        const left = this.visitNode(node.left)!;
        const right = this.visitNode(node.right)!;
        return this.pow(left, right, node);
      }
    }
    return this.visitEachChild(node);
  }

  private pow(value: Node, exponent: Node, node: Node): Node {
    const call = this.factory.createGlobalMethodCall('Math', 'pow', [value, exponent]);
    call.pos = node.pos;
    call.end = node.end;
    return call;
  }

  private visitAssignment(node: BinaryExpression): Node {
    const factory = this.factory;
    const context = this.context;
    // The parenthesized or partially emitted wrappers around the target are not part of its access chain.
    const left = skipOuterExpressions(this.visitNode(node.left)!);
    const right = this.visitNode(node.right)!;
    let expressionTemp: Node | undefined;
    let objectExpression: Node | undefined;
    if (left instanceof ElementAccessExpression || left instanceof PropertyAccessExpression) {
      const expression = left.expression;
      expressionTemp = expression;
      objectExpression = expression;
      // Assigning `super` to a temp would be invalid; it evaluates to the same value each time.
      if (expression.kind !== SyntaxKind.SuperKeyword) {
        expressionTemp = context.addVariableDeclaration(factory.createTempVariable(0));
        const assignment = factory.createAssignment(expressionTemp, expression);
        assignment.pos = expression.pos;
        assignment.end = expression.end;
        objectExpression = assignment;
      }
    }
    let target: Node;
    let value: Node;
    if (left instanceof ElementAccessExpression) {
      // `a[x] **= b` -> `(_a = a)[_x = x] = Math.pow(_a[_x], b)`
      const argument = context.addVariableDeclaration(factory.createTempVariable(0));
      const argumentAssignment = factory.createAssignment(argument, left.argumentExpression);
      argumentAssignment.pos = left.argumentExpression.pos;
      argumentAssignment.end = left.argumentExpression.end;
      target = factory.createElementAccessExpression(objectExpression!, argumentAssignment);
      value = factory.createElementAccessExpression(expressionTemp!, argument);
      value.pos = left.pos;
      value.end = left.end;
    } else if (left instanceof PropertyAccessExpression) {
      // `a.x **= b` -> `(_a = a).x = Math.pow(_a.x, b)`
      target = factory.createPropertyAccessExpression(objectExpression!, left.name);
      target.pos = left.pos;
      target.end = left.end;
      value = factory.createPropertyAccessExpression(expressionTemp!, left.name);
      value.pos = left.pos;
      value.end = left.end;
    } else {
      // `a **= b` -> `a = Math.pow(a, b)`
      target = left;
      value = left;
    }
    const result = factory.createAssignment(target, this.pow(value, right, node));
    result.pos = node.pos;
    result.end = node.end;
    return result;
  }
}
