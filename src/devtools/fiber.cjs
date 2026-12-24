'use strict';

module.exports = function createInspector({ sources, hooks, roots, fail, now, fits, session, protectedField, maskText }) {
  let identities = new WeakMap();
  let previous = new WeakMap();
  let nextId = 0;

  // React owns the Fiber links. Everything supplied by the app, including
  // names, props, styles and context, is read through own data descriptors.
  function own(object, key) {
    if (!object || (typeof object !== 'object' && typeof object !== 'function')) return;
    try { return Object.getOwnPropertyDescriptor(object, key)?.value; } catch {}
  }
  function nameOf(type) {
    const inner = own(type, 'render') ?? own(type, 'type');
    const name = typeof type === 'string' ? type :
      own(type, 'displayName') || own(type, 'name') || own(inner, 'displayName') || own(inner, 'name');
    return typeof name === 'string' && /^[\w$.() -]{1,128}$/.test(name) && /\w/.test(name) ? name : 'Anonymous';
  }
  function identity(fiber) {
    let id = identities.get(fiber) || identities.get(fiber.alternate);
    if (id === undefined) id = ++nextId;
    identities.set(fiber, id);
    return id;
  }

  // A bailout may reuse a child whose return still points into the old
  // buffer. Carry the actual parent while descending from current instead.
  function walk(root, visit, budget) {
    const stack = [[root.current, null]];
    while (stack.length) {
      if (--budget.left < 0 || (budget.left % 64 === 0 && now() >= budget.until)) return false;
      const [fiber, parent] = stack.pop();
      if (fiber.sibling) stack.push([fiber.sibling, parent]);
      const node = visit(fiber, parent);
      if (fiber.child) stack.push([fiber.child, node || parent]);
    }
    return true;
  }

  function describe(fiber) {
    if (![0, 1, 5, 11, 14, 15].includes(fiber.tag)) return;
    const source = sources.get(fiber.memoizedProps);
    const fabricTag = fiber.tag === 5 ? fiber.stateNode?.canonical?.nativeTag : undefined;
    return { id: identity(fiber), name: nameOf(fiber.type), source, fabricTag };
  }

  function routeName(value) {
    if (typeof own(value, 'getState') !== 'function' || typeof own(value, 'setState') !== 'function') return;
    return activeRoute(own(value, 'state'));
  }
  function activeRoute(state) {
    for (let depth = 0; depth < 16; depth++) {
      const index = own(state, 'index');
      const routes = own(state, 'routes');
      if (!Number.isInteger(index) || index < 0 || !Array.isArray(routes)) return;
      const route = own(routes, index);
      const name = own(route, 'name');
      if (typeof name !== 'string' || !/^[\w.-]{1,128}$/.test(name)) return;
      state = own(route, 'state');
      if (state == null) return name;
    }
  }

  function index(until) {
    const budget = { left: 20000, until };
    const nodes = [];
    const tags = new Map();
    const routes = [], stacks = [];
    for (const root of roots) {
      const complete = walk(root, (fiber, parent) => {
        if (fiber.tag === 10 && parent?.info.name === 'BaseNavigationContainer') {
          const route = routeName(own(fiber.memoizedProps, 'value'));
          if (route) routes.push(route);
        }
        const info = describe(fiber);
        if (!info) return;
        // React Navigation may not publish container state until the first
        // navigation. The mounted native stack already has its initial state.
        if (info.name === 'NativeStackView' && own(fiber.memoizedProps, 'descriptors') &&
            own(fiber.memoizedProps, 'navigation')) {
          const name = activeRoute(own(fiber.memoizedProps, 'state'));
          if (name) stacks.push(name);
        }
        const node = { fiber, info, parent };
        nodes.push(node);
        if (info.fabricTag) tags.set(info.fabricTag, tags.has(info.fabricTag) ? null : node);
        return node;
      }, budget);
      if (!complete) fail(now() >= until ? 'TIMEOUT' : 'UNSUPPORTED', 'Fiber traversal limit reached');
    }
    if (!routes.length) routes.push(...stacks);
    const route = routes.length === 1 ? { source: 'react', name: routes[0] } :
      { source: 'react', reason: routes.length ? 'Ambiguous navigation state' : 'Navigation state unavailable' };
    return { nodes, tags, route };
  }

  const sensitive = /pass(word|code|phrase)?|pin|otp|token|secret|credential|cookie|auth|api.?key|session|private|secure|bearer|signature|header|^(defaultValue|value|text|children|ref|key)$/i;
  const safeKey = key => typeof key === 'string' && /^[A-Za-z_$][\w$]{0,63}$/.test(key) && !(session ? protectedField(key) : sensitive.test(key));
  function preview(value, style) {
    if (value === null || typeof value === 'boolean' || Number.isFinite(value)) return String(value);
    if (typeof value === 'string') {
      if (session) return maskText(value.slice(0, 256));
      if (style && /^(?:#[a-f\d]{3,8}|row|column|center|stretch|flex-start|flex-end|absolute|relative|none|flex|bold|normal)$/i.test(value)) return value;
      return '[redacted]';
    }
    return '[' + typeof value + ']';
  }
  function statePreview(label, value) {
    // Hosted requires a named hook. Local inspection also exposes anonymous state.
    return session || label ? preview(value) : '[redacted]';
  }
  function credentialInput(type, key) {
    if (!/(?:^input$|TextInput(?:ComponentView|View)?$|EditText$|TextField$)/i.test(type)) return false;
    return /(?:^|[^a-z0-9])(?:password|passcode|passphrase|pin|otp|one[ _-]?time[ _-]?code|token|secret|api[ _-]?key|credit[ _-]?card)(?:$|[^a-z0-9])/i
      .test(key.replace(/([a-z0-9])([A-Z])/g, '$1 $2'));
  }
  function protectedInput(fiber) {
    const props = fiber.memoizedProps;
    if (own(props, 'secureTextEntry') === true) return true;
    if (!session) return false;
    for (const key of ['autoComplete', 'textContentType']) {
      const hint = own(props, key);
      if (typeof hint === 'string' && /password|otp|onetimecode|^(creditcard|giftcard|ccnumber|cccsc|ccexp|pin)/i
          .test(hint.replace(/[-_]/g, ''))) return true;
    }
    const type = nameOf(fiber.type);
    return ['testID', 'name'].some(key => {
      const value = own(props, key);
      return typeof value === 'string' && credentialInput(type, value);
    });
  }
  function fields(fiber) {
    const props = [], styles = new Map(), state = [], context = [];
    let truncated = false;
    const object = fiber.memoizedProps;
    if (protectedInput(fiber)) return { reason: 'Protected input' };
    function append(input, target, style) {
      if (!input || typeof input !== 'object') return;
      let left = 64;
      for (const key in input) {
        if (!left--) { truncated = true; break; }
        if (!safeKey(key) || (!style && key === 'style')) continue;
        const value = own(input, key);
        if (value === undefined) continue;
        const field = { name: key, value: preview(value, style) };
        if (style) {
          if (target.size === 64 && !target.has(key)) { truncated = true; break; }
          target.set(key, field);
        } else target.push(field);
      }
    }
    append(object, props, false);
    const stack = [own(object, 'style')];
    for (let left = 32; stack.length && left--; ) {
      const style = stack.pop();
      if (Array.isArray(style)) {
        const length = own(style, 'length');
        if (length > 32) truncated = true;
        for (let i = Math.min(32, length) - 1; i >= 0; --i) stack.push(own(style, i));
      } else append(style, styles, true);
    }
    if (stack.length) truncated = true;
    if ([0, 11, 15].includes(fiber.tag)) {
      let hook = fiber.memoizedState;
      for (let i = 0; hook && i < 64; i++, hook = own(hook, 'next')) {
        const dispatch = own(own(hook, 'queue'), 'dispatch');
        if (typeof dispatch !== 'function') continue;
        const label = hooks.get(dispatch)?.label;
        if (label && !safeKey(label)) continue;
        const value = own(hook, 'memoizedState');
        state.push({ name: label || 'state[' + i + ']', value: statePreview(label, value) });
      }
      if (hook) truncated = true;
    }
    let dependency = fiber.dependencies?.firstContext;
    for (let i = 0; dependency && i < 32; i++, dependency = own(dependency, 'next')) {
      const label = own(own(dependency, 'context'), 'displayName');
      if (label && !safeKey(label)) continue;
      context.push({ name: label || 'Context[' + i + ']', value: statePreview(label, own(dependency, 'memoizedValue')) });
    }
    if (dependency) truncated = true;
    return { props, styles: Array.from(styles.values()), hooks: state, context,
      reason: truncated ? 'Field limit reached' : undefined };
  }
  function diff(before, after) {
    const changes = [];
    for (const section of ['props', 'styles', 'hooks', 'context']) {
      const earlier = new Map((before?.[section] || []).map(field => [field.name, field.value]));
      const later = new Map((after[section] || []).map(field => [field.name, field.value]));
      for (const key of new Set([...earlier.keys(), ...later.keys()])) {
        if (earlier.get(key) === later.get(key)) continue;
        changes.push({ name: section + '.' + key, before: earlier.get(key) ?? '[absent]', after: later.get(key) ?? '[absent]' });
      }
    }
    return changes;
  }

  function inspect(request, commitSeq, until) {
    const { nodes, tags, route } = index(until);
    let omitted = 0;
    const budget = { bytes: 220 * 1024 };
    if (request.op === 'owners') {
      const owners = [];
      for (const tag of request.tags) {
        let node = tags.get(tag);
        const components = [];
        let reason = node === null ? 'Ambiguous Fabric tag' : !node ? 'No current Fiber' : undefined;
        for (; node; node = node.parent) {
          const { name, source } = node.info;
          if (node.fiber.tag === 5 && !source) continue;
          if (components.length === 32) { reason = 'Owner chain truncated'; omitted++; break; }
          components.push({ name, source });
        }
        const item = { tag, components, reason };
        if (!fits(item, budget)) { omitted += request.tags.length - owners.length; break; }
        owners.push(item);
      }
      return { commitSeq, owners, route, omitted };
    }
    let selection = nodes;
    if (request.tag) {
      let node = tags.get(request.tag);
      if (node === null) fail('AMBIGUOUS', 'Ambiguous Fabric tag');
      if (!node) fail('STALE_REF', 'No current Fiber');
      if (protectedInput(node.fiber)) fail('UNSUPPORTED', 'Protected input');
      selection = [];
      for (; node; node = node.parent) selection.push(node);
    }
    if (request.component) {
      selection = selection.filter(node => node.info.name === request.component);
      if (!selection.length) fail('NOT_FOUND', 'No matching component');
      if (selection.length !== 1) fail('AMBIGUOUS', 'Multiple matching components');
    }
    const components = [];
    for (const { fiber, info, parent } of selection) {
      if (components.length === 512 || now() >= until) break;
      const item = { ...info, parentId: parent?.info.id };
      let data;
      if (request.tag || request.component) {
        data = fields(fiber);
        const before = previous.get(fiber) ?? previous.get(fiber.alternate);
        const protectedInput = session && data.reason === 'Protected input';
        const changes = before && !protectedInput ? diff(before, data) : [];
        if (changes.length > 64) omitted += changes.length - 64;
        if (protectedInput) item.reason = data.reason;
        else {
          if (session && data.reason) data.reason = 'Component inspection limited';
          Object.assign(item, data, { baseline: !before, changes: changes.slice(0, 64) });
        }
      }
      if (!fits(item, budget)) break;
      if (data) {
        previous.set(fiber, data);
        if (fiber.alternate) previous.set(fiber.alternate, data);
      }
      components.push(item);
    }
    return { source: 'react', components, commitSeq, omitted: omitted + selection.length - components.length };
  }

  function tracked(fiber) {
    if (sources.has(fiber.memoizedProps)) return true;
    let hook = fiber.memoizedState;
    for (let i = 0; hook && i < 64; i++, hook = own(hook, 'next')) {
      if (hooks.has(own(own(hook, 'queue'), 'dispatch'))) return true;
    }
    return false;
  }
  function target(tag, until) {
    // Actions only need the identity, not the component tree or route.
    // Still finish the scan so duplicate tags cannot produce a positive match.
    const budget = { left: 20000, until };
    let match, duplicate = false;
    for (const root of roots) {
      const complete = walk(root, fiber => {
        if (fiber.tag !== 5 || fiber.stateNode?.canonical?.nativeTag !== tag) return;
        if (match) duplicate = true;
        match = fiber;
      }, budget);
      if (!complete || duplicate) return;
    }
    if (match && !protectedInput(match)) return match.stateNode.canonical;
  }
  function reset() {
    identities = new WeakMap();
    previous = new WeakMap();
    nextId = 0;
  }
  return { reset, inspect, describe, walk, fields, diff, tracked, target, own };
};
