import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const limit = 512 * 1024;

function readText(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw Error();
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!n) break;
      offset += n;
    }
    if (offset !== stat.size) throw Error();
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset));
  } finally { closeSync(fd); }
}

function hasMetroEntry(manifest: string) {
  try {
    const resolve = createRequire(manifest).resolve;
    return statSync(resolve('rnbox/metro')).isFile();
  } catch { return false; }
}

// Match the documented top-level exports only. A parse cannot establish which config Metro ran.
function wrapped(source: string) {
  const { parse } = createRequire(import.meta.url)('@babel/parser') as typeof import('@babel/parser');
  const { body } = parse(source, { sourceType: 'unambiguous', attachComment: false }).program;
  const shadows = (name?: string) => name === 'require' || name === 'module';
  const names = new Set<string>();
  let factory = false;
  for (const stmt of body) {
    if ((stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration') && shadows(stmt.id?.name)) return false;
    if (stmt.type === 'ImportDeclaration') {
      for (const spec of stmt.specifiers) {
        if (shadows(spec.local.name)) return false;
        if (spec.type !== 'ImportSpecifier' || spec.imported.type !== 'Identifier') continue;
        if (stmt.source.value === 'rnbox/metro' && spec.imported.name === 'withRNBox') names.add(spec.local.name);
        if (stmt.source.value === 'node:module' && spec.imported.name === 'createRequire' &&
            spec.local.name === 'createRequire') factory = true;
      }
    }
    if (stmt.type !== 'VariableDeclaration') continue;
    for (const { id, init } of stmt.declarations) {
      if (id.type === 'Identifier' && shadows(id.name)) return false;
      if (id.type !== 'ObjectPattern') continue;
      const imported = stmt.kind === 'const' && init?.type === 'CallExpression' && metroImport(init);
      for (const prop of id.properties) {
        if (prop.type !== 'ObjectProperty' || prop.value.type !== 'Identifier') continue;
        if (shadows(prop.value.name)) return false;
        if (imported && !prop.computed && prop.key.type === 'Identifier' && prop.key.name === 'withRNBox')
          names.add(prop.value.name);
      }
    }
  }

  type Expression = Extract<(typeof body)[number], { type: 'ExpressionStatement' }>['expression'];
  function metroImport(call: Extract<Expression, { type: 'CallExpression' }>) {
    const [path] = call.arguments;
    if (call.arguments.length !== 1 || path?.type !== 'StringLiteral' || path.value !== 'rnbox/metro') return false;
    const fn = call.callee;
    if (fn.type === 'Identifier') return fn.name === 'require';
    return factory && fn.type === 'CallExpression' && fn.callee.type === 'Identifier' &&
      fn.callee.name === 'createRequire' && source.slice(fn.start!, fn.end!) === 'createRequire(import.meta.url)';
  }
  function applied(value: Expression) {
    if (value.type !== 'CallExpression' || value.arguments.length !== 1 || value.arguments[0]?.type === 'SpreadElement')
      return false;
    const fn = value.callee;
    return fn.type === 'Identifier' ? names.has(fn.name) :
      fn.type === 'MemberExpression' && !fn.computed && fn.property.type === 'Identifier' &&
      fn.property.name === 'withRNBox' && fn.object.type === 'CallExpression' && metroImport(fn.object);
  }
  const guard = (test: Expression) => /^process\.env\.NODE_ENV\s*!==\s*(['"])production\1$/.test(source.slice(test.start!, test.end!));
  const last = body.findLast(stmt => stmt.type !== 'ThrowStatement' && stmt.type !== 'EmptyStatement' &&
    !(stmt.type === 'ExpressionStatement' && stmt.expression.type === 'CallExpression'));
  if (last?.type === 'ExportDefaultDeclaration') {
    const value = last.declaration;
    return value.type === 'ConditionalExpression' ? guard(value.test) && applied(value.consequent) :
      value.type === 'CallExpression' && applied(value);
  }
  const stmt = last?.type === 'IfStatement' && !last.alternate && guard(last.test) ? last.consequent : last;
  if (stmt?.type !== 'ExpressionStatement') return false;
  const expr = stmt.expression;
  return expr.type === 'AssignmentExpression' && expr.operator === '=' && expr.left.type === 'MemberExpression' &&
    !expr.left.computed && expr.left.object.type === 'Identifier' && expr.left.object.name === 'module' &&
    expr.left.property.type === 'Identifier' && expr.left.property.name === 'exports' && applied(expr.right);
}

// Static evidence only. Config modules can execute arbitrary project code.
export function doctor(root: string) {
  const manifest = join(root, 'package.json');
  const pkg = JSON.parse(readText(manifest));
  const dependency = pkg?.devDependencies?.rnbox;
  const checks: { name: string; state: 'found' | 'missing' | 'unknown'; hint?: string }[] = [];
  if (typeof dependency === 'string' && dependency.trim() && !pkg.dependencies?.rnbox)
    checks.push({ name: 'devDependency', state: 'found' });
  else checks.push({ name: 'devDependency', state: 'missing', hint: 'Add rnbox to the app devDependencies only.' });
  if (hasMetroEntry(manifest)) checks.push({ name: 'rnbox/metro', state: 'found' });
  else checks.push({ name: 'rnbox/metro', state: 'missing', hint: 'Install the app dependencies with a build that exports rnbox/metro.' });

  const configs = ['js', 'cjs', 'mjs', 'ts', 'cts', 'mts'].map(ext => join(root, 'metro.config.' + ext))
    .filter(path => lstatSync(path, { throwIfNoEntry: false }));
  if (!configs.length && pkg?.metro === undefined) {
    const base = pkg?.dependencies?.expo || pkg?.devDependencies?.expo ? 'expo/metro-config' : '@react-native/metro-config';
    checks.push({ name: 'metroConfig', state: 'missing',
      hint: 'Create metro.config.js using getDefaultConfig from ' + base + ' and wrap the final config with withRNBox from rnbox/metro.' });
  } else {
    let evidence = false;
    if (configs.length === 1 && pkg?.metro === undefined) {
      try {
        const source = readText(configs[0]!);
        evidence = wrapped(source);
      } catch { /* Unsupported syntax, linked, oversized or unreadable config. */ }
    }
    checks.push({ name: 'metroConfig', state: evidence ? 'found' : 'unknown',
      hint: evidence ? 'Confirm the running Debug app with embedded verify.' :
        'Check that the active Metro config wraps its final export with withRNBox from rnbox/metro.' });
  }
  return { ok: checks.every(c => c.state === 'found'), checks };
}
