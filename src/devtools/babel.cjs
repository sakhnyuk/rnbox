'use strict';

const { relative, isAbsolute, sep } = require('node:path');

module.exports = ({ types: t }) => ({
  visitor: {
    Program(program, state) {
      if (!state.filename) return;
      const file = relative(state.opts.projectRoot, state.filename).split(sep).join('/');
      if (/[\0\r\n]/.test(file) || file.length > 512 || /[\\?#]/.test(file) || file.startsWith('../') || isAbsolute(file) || file.split('/').includes('node_modules')) return;

      function api(name) {
        const tools = t.memberExpression(t.identifier('globalThis'), t.identifier('__RNBoxDevTools'));
        if (!state.opts.optional) return t.memberExpression(tools, t.identifier(name));
        // Some auxiliary graphs omit React Native setup. Preserve the original
        // element, hook pair or callable even when the observer is absent.
        const value = t.identifier('value');
        return t.logicalExpression('??', t.optionalMemberExpression(tools, t.identifier(name), false, true),
          t.arrowFunctionExpression([value], t.cloneNode(value)));
      }

      // Traverse before JSX lowering. Return the same object, including frozen
      // React 19 elements. Never extend props or replace setter identities.
      function mark(p, method, extra = []) {
        const loc = p.node.loc?.start;
        if (!loc || p.scope.hasBinding('globalThis', true)) return;
        const call = t.callExpression(api(method), [
          p.node, t.stringLiteral(file), t.numericLiteral(loc.line),
          t.numericLiteral(loc.column + 1), ...extra,
        ]);
        const child = p.parentPath.isJSXElement() || p.parentPath.isJSXFragment() || p.parentPath.isJSXAttribute();
        p.replaceWith(child ? t.jsxExpressionContainer(call) : call);
        p.skip();
      }

      const setters = new Set();
      const captures = new Map();
      program.traverse({
        Function: {
          exit(p) {
            const capture = captures.get(p.node);
            if (!capture) return;
            const body = p.node.body.body;
            const declaration = t.variableDeclaration('const', [
              t.variableDeclarator(t.cloneNode(capture), t.callExpression(api('enter'), [])),
            ]);
            const leave = t.expressionStatement(t.callExpression(api('leave'), [t.cloneNode(capture)]));
            p.node.body.body = [declaration, t.tryStatement(t.blockStatement(body), null, t.blockStatement([leave]))];
          },
        },
        'JSXElement|JSXFragment': { exit(p) { if (state.opts.jsx !== false) mark(p, 'source'); } },
        CallExpression: {
          exit(p) {
            const declarator = p.parentPath;
            const callee = p.node.callee;
            if (!t.isIdentifier(callee) || p.scope.hasBinding('globalThis', true)) return;
            const reference = p.scope.getBinding(callee.name);
            const dispatch = state.opts.dispatch !== false && setters.has(reference);
            const loc = p.node.loc?.start;
            if (loc && (dispatch || (state.opts.fetch !== false && callee.name === 'fetch' && !reference))) {
              const args = [callee, t.stringLiteral(dispatch ? 'dispatch' : 'fetch'),
                t.stringLiteral(file), t.numericLiteral(loc.line), t.numericLiteral(loc.column + 1)];
              const fn = p.getFunctionParent();
              if (fn?.node.async && !fn.node.generator && fn.get('body').isBlockStatement() &&
                  p.findParent(parent => parent === fn.get('body'))) {
                if (!captures.has(fn.node)) captures.set(fn.node, fn.scope.generateUidIdentifier('action'));
                args.push(t.cloneNode(captures.get(fn.node)));
              }
              p.node.callee = t.callExpression(api('site'), args);
              return;
            }
            if (state.opts.hooks === false || !declarator.isVariableDeclarator() || !t.isArrayPattern(declarator.node.id)) return;
            const binding = reference?.path;
            if (!binding?.isImportSpecifier() || binding.parent.source.value !== 'react') return;
            const kind = binding.node.imported.name;
            if (kind !== 'useState' && kind !== 'useReducer') return;
            const [label, setter] = declarator.node.id.elements;
            const local = t.isIdentifier(setter) && p.scope.getBinding(setter.name);
            if (local?.constant) setters.add(local);
            mark(p, 'hook', t.isIdentifier(label) ? [t.stringLiteral(label.name)] : []);
          },
        },
      });
    },
  },
});

// Limit RN changes to the guarded callback invocations for Fabric click and
// change. In particular, leave responder releases and ignored clicks alone.
module.exports.handlers = ({ types: t }) => ({
  visitor: {
    Program(program, state) {
      const press = state.filename.endsWith('/Pressability.js');
      program.traverse({
        CallExpression(p) {
          const { callee, arguments: args } = p.node;
          const fn = p.getFunctionParent()?.parentPath;
          if (args.length !== 1) return;
          if (press) {
            if (!fn?.isObjectProperty() || !t.isIdentifier(fn.node.key, { name: 'onClick' }) ||
                !t.isIdentifier(callee, { name: 'onPress' }) || !t.isIdentifier(args[0], { name: 'event' })) return;
          } else if (!fn?.isVariableDeclarator() || !t.isIdentifier(fn.node.id, { name: '_onChange' }) ||
              !t.isMemberExpression(callee) || callee.computed || !t.isIdentifier(callee.object, { name: 'props' }) ||
              !['onChange', 'onChangeText'].includes(callee.property.name)) return;
          const api = t.memberExpression(t.identifier('globalThis'), t.identifier('__RNBoxDevTools'));
          p.replaceWith(t.callExpression(t.memberExpression(api, t.identifier('call')), [
            t.stringLiteral(press ? 'press' : 'fill'), t.identifier('event'), callee,
            press ? t.unaryExpression('void', t.numericLiteral(0)) : t.identifier('props'), args[0],
          ]));
          p.skip();
        },
      });
    },
  },
});
