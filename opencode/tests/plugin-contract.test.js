'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PLUGIN_ROOT = path.resolve(__dirname, '..');
const OPEN_TUNNEL_PATH = '/api/v1/host/manage/opentunnel';
const DAY_MS = 86400000;

function parseToml(text) {
  const root = {};
  let current = root;
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.includes(' #')) line = line.slice(0, line.indexOf(' #')).trim();
    const section = /^\[\[([^\]]+)\]\]$/.exec(line);
    if (section) {
      const key = section[1].trim();
      if (!Array.isArray(root[key])) root[key] = [];
      current = {};
      root[key].push(current);
      continue;
    }
    const eq = line.indexOf('=');
    assert.ok(eq > 0, `invalid TOML line: ${rawLine}`);
    const key = line.slice(0, eq).trim();
    const rawValue = line.slice(eq + 1).trim();
    let value;
    if (rawValue === 'true') value = true;
    else if (rawValue === 'false') value = false;
    else if (rawValue.startsWith('"') && rawValue.endsWith('"')) value = JSON.parse(rawValue);
    else if (rawValue.startsWith('[') && rawValue.endsWith(']')) value = JSON.parse(rawValue);
    else value = rawValue;
    current[key] = value;
  }
  return root;
}

function makeSignal() {
  let version = 0;
  const listeners = [];
  return {
    Fire(...args) {
      version += 1;
      for (const listener of listeners.slice()) listener(...args);
    },
    Version() {
      return version;
    },
    Connect(callback) {
      listeners.push(callback);
      return {
        Connected: true,
        Disconnect() {
          const index = listeners.indexOf(callback);
          if (index >= 0) listeners.splice(index, 1);
        },
      };
    },
    Once(callback) {
      const connection = this.Connect((...args) => {
        connection.Disconnect();
        callback(...args);
      });
      return connection;
    },
    Wait() {
      return new Promise((resolve) => {
        this.Once((...args) => resolve(args.length <= 1 ? args[0] : args));
      });
    },
  };
}

function makeEditor(initial) {
  let text = typeof initial === 'string' ? initial : '';
  let version = 0;
  const changed = makeSignal();
  return {
    Text() {
      return text;
    },
    SetText(value) {
      const next = String(value);
      if (next !== text) {
        text = next;
        version += 1;
        changed.Fire(text);
      }
    },
    Version() {
      return version;
    },
    Focus() {},
    Blur() {},
    SelectAll() {},
    Focused() {
      return false;
    },
    Selection() {
      return { start: 0, stop: 0 };
    },
    SetSelection() {},
    SelectionUtf16() {
      return { anchor: 0, focus: 0 };
    },
    SetSelectionUtf16() {
      return false;
    },
    Insert(value) {
      text += String(value);
      version += 1;
      changed.Fire(text);
    },
    Undo() {},
    Redo() {},
    Changed: changed,
    Submitted: makeSignal(),
    FocusChanged: makeSignal(),
    KeyPressed: makeSignal(),
  };
}

const BUILTIN_ICON_NAMES = new Set([
  'align-right', 'appearance', 'archive', 'arrow-down-to-line', 'arrow-left', 'arrow-right', 'arrow-undo-down',
  'arrow-up', 'arrow-up-right', 'brain', 'branch', 'branch-out', 'bubble-5', 'bullet-list', 'check', 'check-small',
  'checklist', 'chevron-double-right', 'chevron-down', 'chevron-grabber-vertical', 'chevron-left', 'chevron-right',
  'circle-ban-sign', 'circle-ban-sign-bold', 'circle-check', 'circle-check-bold', 'circle-exclamation', 'circle-x',
  'circle-xmark', 'clock', 'close', 'close-small', 'cloud-upload', 'code', 'code-lines', 'code-slash', 'collapse',
  'comment', 'console', 'copy', 'cube', 'dash', 'dash-bold', 'discord', 'dot-grid', 'download', 'edit', 'edit-small-2',
  'enter', 'expand', 'extensions', 'eye', 'file-document', 'file-tree', 'file-tree-active', 'filetree',
  'fill-triangle-down', 'flask', 'folder', 'folder-add-left', 'fork', 'github', 'glasses', 'globe', 'graduation-cap',
  'grid-plus', 'help', 'help-bold', 'info', 'keyboard', 'layout-bottom', 'layout-bottom-full', 'layout-bottom-partial',
  'layout-left', 'layout-left-full', 'layout-left-partial', 'layout-right', 'layout-right-full', 'layout-right-partial',
  'link', 'lock', 'magnifying-glass', 'magnifying-glass-menu', 'mcp', 'menu', 'minus', 'models', 'monitor',
  'new-session', 'new-session-active', 'notifications', 'open-file', 'outline-arrow-left', 'outline-arrow-right',
  'outline-arrow-to-corner-top-right', 'outline-arrow-up-right', 'outline-audio', 'outline-brain',
  'outline-browser-annotate', 'outline-chevron-down', 'outline-chevron-right', 'outline-code-brackets',
  'outline-console', 'outline-cookie', 'outline-copy', 'outline-dots', 'outline-expand', 'outline-eye',
  'outline-eye-slash', 'outline-globe', 'outline-globe-plus', 'outline-hexagonal-warning', 'outline-list-changelog',
  'outline-magnifier-minus', 'outline-magnifier-plus', 'outline-maximize', 'outline-pair', 'outline-photo',
  'outline-quote', 'outline-reset', 'outline-rotate-clockwise', 'outline-share', 'outline-sliders',
  'outline-square-arrow', 'outline-steer', 'outline-text', 'outline-trash', 'outline-undo', 'outline-video',
  'outline-wave-audio', 'outline-worktree', 'outline-xmark', 'pencil-line', 'photo', 'plus', 'plus-small',
  'post-skill', 'prompt', 'providers', 'refresh', 'reset', 'review', 'review-active', 'review-arrow-left',
  'review-arrow-right', 'review-collapse-lines', 'review-expand-lines', 'review-split', 'review-unified',
  'select-chevron', 'select-element', 'selector', 'server', 'settings-gear', 'share', 'shield', 'sidebar',
  'sidebar-active', 'sliders', 'speech-bubble', 'split', 'square-arrow-top-right', 'status', 'status-active', 'stop',
  'task', 'terminal', 'terminal-active', 'text-wrap', 'trash', 'unified', 'warning', 'warning-bold', 'waveform',
  'window-analytics', 'window-cursor', 'workspace', 'workspace-isolated', 'workspace-new', 'xmark-small',
]);

const SEMANTIC_TOKENS = new Set([
  'bg-base', 'bg-weak', 'bg-strong', 'surface-1', 'surface-2', 'surface-3', 'surface-4', 'surface-hover',
  'surface-press', 'surface-selected', 'surface-inverse', 'text-strong', 'text-base', 'text-weak', 'text-weaker',
  'text-muted', 'text-faint', 'text-chrome', 'text-on-accent', 'text-interactive', 'icon-strong', 'icon-base',
  'icon-weak', 'icon-weaker', 'icon-on-accent', 'border-strong', 'border-base', 'border-weak', 'border-focus',
  'accent', 'accent-hover', 'accent-subtle', 'status-success', 'status-warning', 'status-danger', 'status-info',
  'status-success-bg', 'status-warning-bg', 'status-danger-bg', 'status-info-bg', 'status-danger-strong',
  'avatar-orange', 'avatar-yellow', 'avatar-cyan', 'avatar-green', 'avatar-red', 'avatar-pink', 'avatar-blue',
  'avatar-purple', 'avatar-text', 'avatar-ring', 'markdown-heading', 'markdown-strong', 'markdown-emph',
  'markdown-quote', 'markdown-code',
]);

const ROLE_VALUES = new Set([
  'none', 'group', 'region', 'button', 'link', 'switch', 'checkbox', 'radio', 'tab', 'list', 'listitem',
  'heading', 'img', 'status', 'timer', 'alert',
]);
const ALIGN_VALUES = new Set(['start', 'center', 'end', 'stretch']);
const JUSTIFY_VALUES = new Set(['start', 'center', 'end', 'between']);
const BUTTON_VARIANTS = new Set(['neutral', 'contrast', 'primary', 'ghost', 'ghost-muted', 'outline', 'danger', 'submit']);
const CONTROL_SIZES = new Set(['small', 'normal', 'large']);
const TONES = new Set(['success', 'warning', 'danger', 'accent']);
const BADGE_VARIANTS = new Set(['neutral', 'accent', 'subtle', 'warning', 'danger', 'success']);
const PROGRESS_TONES = new Set(['accent', 'success', 'warning', 'danger', 'neutral']);
const FIELD_VARIANTS = new Set(['default', 'filter', 'bare']);
const DIRECTIONS = new Set(['ltr', 'rtl', 'auto']);
const SIDES = new Set(['top', 'bottom', 'left', 'right']);
const TEXT_ALIGNS = new Set(['start', 'center', 'end']);
const FONT_WEIGHTS = new Set(['regular', 'medium', 'semibold', 'bold']);
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

const COMMON_PROPS = [
  'key', 'w', 'h', 'minW', 'minH', 'maxW', 'maxH', 'grow', 'shrink', 'pad', 'px', 'py', 'pt', 'pr', 'pb', 'pl',
  'm', 'mx', 'my', 'mt', 'mr', 'mb', 'ml', 'pin', 'opacity', 'role', 'label', 'help', 'helpSide', 'helpOpen',
  'dir', 'cursor',
];
const BOX_PROPS = [
  'gap', 'align', 'justify', 'center', 'wrap', 'cols', 'aspect', 'fill', 'gradient', 'angle', 'radial', 'cx', 'cy',
  'hover', 'press', 'selected', 'border', 'borderWidth', 'outline', 'outlineWidth', 'radius', 'corners', 'shadow',
  'raise', 'clip', 'scrollY', 'scrollX', 'stickBottom', 'dragAxis', 'focusable', 'disabled', 'onPress', 'menuTrigger',
  'onMiddlePress', 'onHover', 'onScroll', 'onDrag', 'onLink', 'hoverTransition', 'hoverGroup', 'hoverGroupColor',
  'revealOnHover', 'scale', 'rotate', 'origin', 'offset', 'pressScale', 'pressOffset', 'bounce', 'loop', 'enter',
  'exit', 'layout', 'matched', 'matchedCrop', 'color',
];
const FRAME_PROPS = [
  ...COMMON_PROPS, ...BOX_PROPS, 'direction', 'borderSides', 'focusReturn', 'focusGroup', 'keys', 'onKey',
  'onContextMenu', 'stickyTop', 'onFileDrop',
];

const COMPONENT_PROPS = {
  col: new Set([...COMMON_PROPS, ...BOX_PROPS]),
  row: new Set([...COMMON_PROPS, ...BOX_PROPS]),
  box: new Set([...COMMON_PROPS, ...BOX_PROPS]),
  frame: new Set(FRAME_PROPS),
  divider: new Set([...COMMON_PROPS, 'vertical', 'color']),
  spacer: new Set(COMMON_PROPS),
  text: new Set([
    ...COMMON_PROPS, 'size', 'weight', 'lineHeight', 'tracking', 'color', 'mono', 'tabular', 'wrap', 'noWrap',
    'truncate', 'fadeOut', 'selectable', 'textAlign', 'maxLines', 'onLink', 'hoverGroupColor', 'revealOnHover',
  ]),
  icon: new Set([...COMMON_PROPS, 'size', 'color', 'tone', 'hoverGroupColor', 'revealOnHover', 'spin', 'essential']),
  button: new Set([
    ...COMMON_PROPS, 'text', 'icon', 'variant', 'size', 'disabled', 'loading', 'pressed', 'onPress', 'menuTrigger',
    'autofocus', 'focusReturn',
  ]),
  iconButton: new Set([
    ...COMMON_PROPS, 'icon', 'variant', 'size', 'disabled', 'pressed', 'expanded', 'color', 'keybind', 'onPress',
    'menuTrigger', 'autofocus', 'focusReturn',
  ]),
  field: new Set([
    ...COMMON_PROPS, 'editor', 'placeholder', 'size', 'invalid', 'secure', 'disabled', 'readOnly', 'multiline',
    'mono', 'lineNumbers', 'variant', 'icon', 'clearable', 'focusDown', 'keys', 'onSubmit', 'onPaste',
  ]),
  settingsRow: new Set([...COMMON_PROPS, 'id', 'title', 'description']),
  settingsList: new Set([...COMMON_PROPS, 'title', 'catalog']),
  dialogHeader: new Set([...COMMON_PROPS, 'title', 'description', 'badge', 'hideClose', 'closeLabel', 'wrapTitle']),
  loader: new Set([...COMMON_PROPS, 'size']),
  tabs: new Set([...COMMON_PROPS, 'items', 'value', 'variant', 'size', 'onChange']),
  pill: new Set([...COMMON_PROPS, 'text', 'icon', 'tone', 'pressed', 'onPress']),
  badge: new Set([...COMMON_PROPS, 'text', 'variant', 'icon', 'mono', 'standard', 'highContrast']),
  switch: new Set([...COMMON_PROPS, 'checked', 'disabled', 'onChange']),
  collapsible: new Set([
    ...COMMON_PROPS, 'title', 'open', 'icon', 'badge', 'arrow', 'ghost', 'size', 'onToggle',
  ]),
  progressBar: new Set([...COMMON_PROPS, 'value', 'max', 'tone', 'height', 'indeterminate']),
};

function assertColorValue(type, prop, value) {
  if (value == null) return;
  if (typeof value === 'string' && value.startsWith('#')) {
    assert.match(value, HEX_COLOR, `${type}.${prop} must be a #RRGGBB hex color: ${value}`);
    return;
  }
  assert.ok(
    typeof value === 'string' && SEMANTIC_TOKENS.has(value),
    `${type}.${prop} must be a Contract 1.22 SemanticToken or hex color: ${String(value)}`,
  );
}

function assertIconValue(type, prop, value) {
  if (value == null) return;
  if (value === 'dsh-qr-icon') return; // host-provided QR icon from Qr.Encode
  assert.ok(
    typeof value === 'string' && BUILTIN_ICON_NAMES.has(value),
    `${type}.${prop} must be a BuiltinIconName: ${String(value)}`,
  );
}

function validateUiProps(type, props) {
  const allowed = COMPONENT_PROPS[type];
  assert.ok(allowed, `unknown ui component in mock: ${type}`);
  const p = props || {};
  for (const key of Object.keys(p)) {
    assert.ok(allowed.has(key), `${type} received unknown Contract 1.22 prop: ${key}`);
  }
  if ('key' in p && p.key != null) assert.equal(typeof p.key, 'string', `${type}.key must be a string`);
  for (const prop of ['fill', 'border', 'hover', 'press', 'outline', 'color', 'hoverGroupColor']) {
    if (prop in p) assertColorValue(type, prop, p[prop]);
  }
  if (Array.isArray(p.gradient)) {
    for (const stop of p.gradient) assertColorValue(type, 'gradient', stop);
  }
  if ('icon' in p) assertIconValue(type, 'icon', p.icon);
  if ('role' in p && p.role != null) {
    assert.ok(ROLE_VALUES.has(p.role), `${type}.role invalid: ${p.role}`);
  }
  if ('align' in p && p.align != null) {
    assert.ok(ALIGN_VALUES.has(p.align), `${type}.align invalid: ${p.align}`);
  }
  if ('justify' in p && p.justify != null) {
    assert.ok(JUSTIFY_VALUES.has(p.justify), `${type}.justify invalid: ${p.justify}`);
  }
  if ('dir' in p && p.dir != null) assert.ok(DIRECTIONS.has(p.dir), `${type}.dir invalid: ${p.dir}`);
  if ('helpSide' in p && p.helpSide != null) assert.ok(SIDES.has(p.helpSide), `${type}.helpSide invalid`);
  if ('textAlign' in p && p.textAlign != null) assert.ok(TEXT_ALIGNS.has(p.textAlign), `${type}.textAlign invalid`);
  if ('weight' in p && p.weight != null) {
    assert.ok(
      typeof p.weight === 'number' || FONT_WEIGHTS.has(p.weight),
      `${type}.weight invalid: ${p.weight}`,
    );
  }
  if (type === 'button' || type === 'iconButton') {
    if ('variant' in p) assert.ok(BUTTON_VARIANTS.has(p.variant), `${type}.variant invalid: ${p.variant}`);
    if ('size' in p) assert.ok(CONTROL_SIZES.has(p.size), `${type}.size invalid: ${p.size}`);
  }
  if (type === 'field') {
    if ('size' in p) assert.ok(CONTROL_SIZES.has(p.size), `field.size invalid: ${p.size}`);
    if ('variant' in p) assert.ok(FIELD_VARIANTS.has(p.variant), `field.variant invalid: ${p.variant}`);
    assert.ok(p.editor && typeof p.editor.Text === 'function', 'field.editor must be an Editor');
  }
  if (type === 'pill') {
    assert.equal(typeof p.text, 'string', 'pill.text is required');
    if ('tone' in p) assert.ok(TONES.has(p.tone), `pill.tone invalid: ${p.tone}`);
  }
  if (type === 'badge') {
    assert.equal(typeof p.text, 'string', 'badge.text is required');
    if ('variant' in p) assert.ok(BADGE_VARIANTS.has(p.variant), `badge.variant invalid: ${p.variant}`);
  }
  if (type === 'progressBar') {
    if ('tone' in p) assert.ok(PROGRESS_TONES.has(p.tone), `progressBar.tone invalid: ${p.tone}`);
    if ('height' in p) assert.ok(p.height >= 2 && p.height <= 32, `progressBar.height out of range: ${p.height}`);
  }
  if (type === 'switch') {
    assert.equal(typeof p.checked, 'boolean', 'switch.checked is required');
  }
  if (type === 'collapsible') {
    assert.equal(typeof p.title, 'string', 'collapsible.title is required');
    assert.equal(typeof p.open, 'boolean', 'collapsible.open is required');
    if ('size' in p) assert.ok(p.size === 'small' || p.size === 'normal', `collapsible.size invalid: ${p.size}`);
    if ('arrow' in p) {
      assert.ok(['start', 'after-title', 'end'].includes(p.arrow), `collapsible.arrow invalid: ${p.arrow}`);
    }
  }
  if (type === 'tabs') {
    assert.ok(Array.isArray(p.items) && p.items.length > 0, 'tabs.items must be a non-empty array');
    assert.equal(typeof p.value, 'string', 'tabs.value is required');
    if ('variant' in p) assert.ok(['pill', 'underline'].includes(p.variant), `tabs.variant invalid: ${p.variant}`);
    if ('size' in p) assert.ok(['small', 'normal'].includes(p.size), `tabs.size invalid: ${p.size}`);
    for (const item of p.items) {
      for (const key of Object.keys(item || {})) {
        assert.ok(['id', 'label', 'icon', 'badge', 'disabled'].includes(key), `tabs item unknown prop: ${key}`);
      }
      assert.equal(typeof item.id, 'string', 'tabs item.id required');
      assert.equal(typeof item.label, 'string', 'tabs item.label required');
      if ('icon' in item) assertIconValue('tabs.item', 'icon', item.icon);
    }
  }
  if (type === 'settingsRow') {
    assert.equal(typeof p.id, 'string', 'settingsRow.id required');
    assert.equal(typeof p.title, 'string', 'settingsRow.title required');
  }
  if (type === 'dialogHeader') {
    assert.equal(typeof p.title, 'string', 'dialogHeader.title required');
  }
}

function createUiMock() {
  const makeNode = (type, props, children, extra = {}) => {
    const normalized = props || {};
    validateUiProps(type, normalized);
    const childList = Array.isArray(children)
      ? children.filter((child) => child != null && child !== false)
      : children == null || children === false
        ? []
        : [children];
    return {
      type,
      props: normalized,
      children: childList,
      ...extra,
    };
  };
  return {
    col: (props, children) => makeNode('col', props, children),
    row: (props, children) => makeNode('row', props, children),
    box: (props, children) => makeNode('box', props, children),
    frame: (props, children) => makeNode('frame', props, children),
    text: (content, props, ...args) => makeNode('text', props, [], { content: String(content), args }),
    icon: (name, props, extra) => {
      assertIconValue('icon', 'name', name);
      return makeNode('icon', props, [], { name, ...(extra ? { extra } : {}) });
    },
    button: (props) => makeNode('button', props, []),
    iconButton: (props) => makeNode('iconButton', props, []),
    field: (props) => makeNode('field', props, []),
    settingsRow: (props, control) => makeNode('settingsRow', props, control ? [control] : []),
    settingsList: (props, rows) => makeNode('settingsList', props, rows || []),
    dialogHeader: (props) => makeNode('dialogHeader', props, []),
    loader: (props) => makeNode('loader', props, []),
    spacer: (props) => makeNode('spacer', props, []),
    divider: (props) => makeNode('divider', props, []),
    tabs: (props) => makeNode('tabs', props, []),
    pill: (props) => makeNode('pill', props, []),
    badge: (props) => makeNode('badge', props, []),
    switch: (props) => makeNode('switch', props, []),
    collapsible: (props, children) => makeNode('collapsible', props, children),
    progressBar: (props) => makeNode('progressBar', props, []),
    hex: (color) => {
      assert.match(String(color), HEX_COLOR, `ui.hex expects #RRGGBB: ${color}`);
      return String(color);
    },
    each: (items, key, version, build) => (items || []).map((item, index) => build(item, index)),
    h: () => null,
    Fragment: 'fragment',
  };
}

function walk(node, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node);
  const children = Array.isArray(node.children) ? node.children : [];
  for (const child of children) walk(child, visit);
}

function findAll(tree, predicate) {
  const found = [];
  walk(tree, (node) => {
    if (predicate(node)) found.push(node);
  });
  return found;
}

function findByKey(tree, key) {
  return findAll(tree, (node) => node.props && node.props.key === key)[0];
}

function textOf(tree) {
  const parts = [];
  walk(tree, (node) => {
    if (!node || !node.type) return;
    const props = node.props || {};
    if (node.type === 'text') parts.push(String(node.content ?? ''));
    if (node.type === 'button' && typeof props.text === 'string') parts.push(props.text);
    if ((node.type === 'badge' || node.type === 'pill') && typeof props.text === 'string') parts.push(props.text);
    if (node.type === 'settingsRow') {
      if (typeof props.title === 'string') parts.push(props.title);
      if (typeof props.description === 'string') parts.push(props.description);
    }
    if (node.type === 'settingsList' && typeof props.title === 'string') parts.push(props.title);
    if (node.type === 'dialogHeader') {
      for (const field of ['title', 'description', 'badge']) {
        if (typeof props[field] === 'string') parts.push(props[field]);
      }
    }
    if (node.type === 'collapsible') {
      if (typeof props.title === 'string') parts.push(props.title);
      if (typeof props.badge === 'string') parts.push(props.badge);
    }
    if (node.type === 'tabs' && Array.isArray(props.items)) {
      for (const item of props.items) {
        if (item && typeof item.label === 'string') parts.push(item.label);
        if (item && typeof item.badge === 'string') parts.push(item.badge);
      }
    }
  });
  return parts.join('\n');
}

function jsonResponse(json, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {},
    text: JSON.stringify(json),
    json,
  };
}

async function waitUntil(predicate, timeoutMs = 1500) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
  throw new Error('waitUntil timed out');
}

function loadPluginSource(filePath, pluginMock, uiMock, taskMock) {
  const source = fs.readFileSync(filePath, 'utf8');
  const module = { exports: {} };
  const localRequire = (specifier) => {
    if (specifier === '@opencode/plugin') return pluginMock;
    if (specifier === '@opencode/ui') return uiMock;
    if (specifier.startsWith('./') || specifier.startsWith('../')) {
      return require(path.resolve(path.dirname(filePath), specifier));
    }
    return require(specifier);
  };
  const runner = new Function('require', 'module', 'exports', 'task', source);
  runner(localRequire, module, module.exports, taskMock);
  return module.exports;
}

function createTaskMock() {
  const spawned = [];
  const pendingDelays = new Set();
  let delayCount = 0;
  const task = {
    spawn(fn) {
      const promise = Promise.resolve().then(fn);
      spawned.push(promise);
      return { cancel() {} };
    },
    delay(seconds, fn) {
      delayCount += 1;
      const entry = { seconds: Number(seconds) || 0, fn, timer: null, cancelled: false };
      const timer = setTimeout(() => {
        pendingDelays.delete(entry);
        if (!entry.cancelled) fn();
      }, Math.max(0, entry.seconds) * 1000);
      if (typeof timer.unref === 'function') timer.unref();
      entry.timer = timer;
      pendingDelays.add(entry);
      return {
        cancel() {
          entry.cancelled = true;
          pendingDelays.delete(entry);
          clearTimeout(timer);
        },
      };
    },
    cancel(handle) {
      if (handle && typeof handle.cancel === 'function') handle.cancel();
    },
    defer(fn) {
      return task.spawn(fn);
    },
    wait(seconds) {
      return new Promise((resolve) => {
        const timer = setTimeout(resolve, Math.max(0, Number(seconds) || 0) * 1000);
        if (typeof timer.unref === 'function') timer.unref();
      });
    },
    get delayCount() {
      return delayCount;
    },
  };
  return {
    task,
    fireDelays(seconds) {
      for (const entry of Array.from(pendingDelays)) {
        if (seconds != null && entry.seconds !== seconds) continue;
        pendingDelays.delete(entry);
        entry.cancelled = true;
        clearTimeout(entry.timer);
        entry.fn();
      }
    },
    async flush() {
      await Promise.resolve();
      await Promise.resolve();
      if (spawned.length) await Promise.allSettled(spawned.slice());
    },
  };
}

function createAppHarness() {
  const processCalls = [];
  let nextOutput = { ok: true, code: 0, stdout: '', stderr: '', timedOut: false };
  const contribution = {
    withdrawn: false,
    Withdraw() {
      this.withdrawn = true;
    },
    Refresh() {},
  };
  let provided = null;
  const disposing = makeSignal();
  const ctx = {
    GetService(name) {
      if (name === 'Process') {
        return {
          async RunAsync(spec) {
            processCalls.push(spec);
            return nextOutput;
          },
          Spawn() {
            throw new Error('not used');
          },
        };
      }
      if (name === 'Contracts') {
        return {
          Provide(id, api) {
            provided = { id, api };
            return contribution;
          },
        };
      }
      throw new Error(`unexpected service ${name}`);
    },
    Disposing: disposing,
  };
  return {
    ctx,
    processCalls,
    disposing,
    contribution,
    getProvided() {
      return provided;
    },
    setOutput(output) {
      nextOutput = output;
    },
  };
}

test('plugin.toml matches contract 1.22 schema and required values', () => {
  const raw = fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.toml'), 'utf8');
  const toml = parseToml(raw);
  const allowedTopLevel = new Set([
    'id', 'name', 'version', 'contract', 'description', 'entry', 'app', 'os', 'channels',
    'capabilities', 'authors', 'homepage', 'license', 'stores', 'settings_search',
  ]);
  for (const key of Object.keys(toml)) {
    assert.ok(allowedTopLevel.has(key), `unknown plugin.toml field: ${key}`);
  }
  assert.equal(toml.id, 'dsh-remote-manager');
  assert.match(toml.id, /^[a-z][a-z0-9-]{0,63}$/);
  assert.equal(toml.name, 'DSH Remote 管理');
  assert.equal(toml.version, '1.0.0');
  assert.match(toml.version, /^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/);
  assert.equal(toml.contract, '1.22');
  assert.match(toml.contract, /^\d+\.\d+$/);
  assert.equal(
    toml.description,
    '连接自建 DSH Remote 服务端：一键开防蹭扫码配对 OpenCode，管理 DSH 设备与 OpenTunnel 隧道',
  );
  assert.equal(toml.entry, 'init.js');
  assert.equal(toml.app, 'app.js');
  assert.equal(toml.license, undefined);

  const allowedCapabilities = new Set([
    'process', 'network', 'workspace-write', 'terminal', 'server-write', 'servers',
    'secrets', 'embeds', 'windows', 'microphone', 'clipboard-read', 'power',
    'server-rpc', 'shaders',
  ]);
  assert.ok(Array.isArray(toml.capabilities));
  assert.equal(new Set(toml.capabilities).size, toml.capabilities.length);
  for (const capability of toml.capabilities) {
    assert.ok(allowedCapabilities.has(capability), `invalid capability: ${capability}`);
  }
  assert.deepEqual(toml.capabilities, ['network', 'secrets', 'server-write', 'process']);

  assert.ok(Array.isArray(toml.stores));
  assert.equal(toml.stores.length, 1);
  for (const store of toml.stores) {
    for (const key of Object.keys(store)) {
      assert.ok(['name', 'scope'].includes(key), `unknown store field: ${key}`);
    }
    assert.equal(typeof store.name, 'string');
    assert.ok(store.scope === undefined || store.scope === 'global' || store.scope === 'session');
  }
  assert.deepEqual(toml.stores, [{ name: 'config', scope: 'global' }]);

  assert.ok(Array.isArray(toml.settings_search));
  assert.equal(toml.settings_search.length, 1);
  const search = toml.settings_search[0];
  const allowedSearchKeys = new Set(['id', 'page', 'title', 'description', 'keywords']);
  for (const key of Object.keys(search)) {
    assert.ok(allowedSearchKeys.has(key), `unknown settings_search field: ${key}`);
  }
  for (const required of ['id', 'page', 'title']) {
    assert.equal(typeof search[required], 'string');
    assert.ok(search[required].length > 0);
  }
  assert.equal(search.id, 'dsh-remote-settings');
  assert.equal(search.page, 'dsh-remote-manager');
  assert.equal(search.title, 'DSH Remote 管理');
  assert.equal(search.description, '配置自建 DSH Remote 服务端地址与 30 天账号登录');
  assert.equal(typeof search.keywords, 'string');
  for (const word of ['dsh', 'remote', 'opentunnel', 'pair', '防蹭']) {
    assert.ok(search.keywords.includes(word), `keywords should include ${word}`);
  }
});

test('package.json satisfies the plugin package contract and exports plugin.toml', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'opencode-dsh-remote');
  assert.equal(pkg.version, '1.0.0');
  assert.equal(pkg.private, true);
  assert.deepEqual(pkg.exports, { './gui-experimental': './plugin.toml' });
  assert.deepEqual(pkg.scripts, { test: 'node --test tests/*.test.js' });
  assert.equal(pkg.dependencies, undefined);
  assert.ok(Array.isArray(pkg.files));
  for (const entry of ['plugin.toml', 'init.js', 'app.js', 'lib/', 'README.md']) {
    assert.ok(pkg.files.includes(entry), `files should include ${entry}`);
  }
  assert.ok(!pkg.files.some((entry) => entry === 'dist' || entry === 'dist/' || entry === 'node_modules/' || entry === '.env'));
});

test('app.js exposes only whitelisted opencode service actions and withdraws the contract on dispose', async () => {
  const appHarness = createAppHarness();
  let appSetup = null;
  const pluginMock = {
    contract: '1.22',
    defineApp(setup) {
      appSetup = setup;
      return { half: 'app' };
    },
    defineWindow() {
      throw new Error('window setup must not be called when loading app.js');
    },
  };
  const exported = loadPluginSource(path.join(PLUGIN_ROOT, 'app.js'), pluginMock, createUiMock(), createTaskMock().task);
  assert.deepEqual(exported, { half: 'app' });
  assert.equal(typeof appSetup, 'function');
  appSetup(appHarness.ctx);

  const provided = appHarness.getProvided();
  assert.equal(provided.id, 'dsh-remote-manager.service');
  assert.equal(Object.isFrozen(provided.api), true);
  assert.deepEqual(Object.keys(provided.api).sort(), ['getRemote', 'setRemote', 'startService']);

  appHarness.setOutput({ ok: true, code: 0, stdout: 'true\n', stderr: '', timedOut: false });
  assert.deepEqual(await provided.api.getRemote(), { ok: true, enabled: true });
  assert.deepEqual(appHarness.processCalls[0], { program: 'opencode', args: ['service', 'get', 'remote'], timeout: 20 });

  appHarness.setOutput({ ok: true, code: 0, stdout: '', stderr: '', timedOut: false });
  assert.deepEqual(await provided.api.setRemote(true), { ok: true });
  assert.deepEqual(appHarness.processCalls[1], { program: 'opencode', args: ['service', 'set', 'remote', 'true'], timeout: 180 });
  assert.deepEqual(await provided.api.setRemote(false), { ok: true });
  assert.deepEqual(appHarness.processCalls[2], { program: 'opencode', args: ['service', 'set', 'remote', 'false'], timeout: 180 });

  const callsBeforeInvalid = appHarness.processCalls.length;
  const invalid = await provided.api.setRemote('true');
  assert.equal(invalid.ok, false);
  assert.equal(appHarness.processCalls.length, callsBeforeInvalid);

  assert.deepEqual(await provided.api.startService(), { ok: true });
  assert.deepEqual(appHarness.processCalls[3], { program: 'opencode', args: ['service', 'start'], timeout: 60 });

  appHarness.setOutput({ ok: false, code: 1, stdout: '', stderr: 'secret-token-should-not-leak', timedOut: false });
  const failed = await provided.api.setRemote(true);
  assert.equal(failed.ok, false);
  assert.ok(!JSON.stringify(failed).includes('secret-token-should-not-leak'));

  appHarness.disposing.Fire('quit');
  assert.equal(appHarness.contribution.withdrawn, true);
  const callsBeforeDisposed = appHarness.processCalls.length;
  const afterDispose = await provided.api.getRemote();
  assert.equal(afterDispose.ok, false);
  assert.equal(appHarness.processCalls.length, callsBeforeDisposed);
});

function createInitHarness(options = {}) {
  const httpRequests = [];
  let httpHandler = options.httpHandler || (async () => jsonResponse({}));
  const settingsOpened = [];
  const copied = [];
  const qrInputs = [];
  const toasts = { success: [], error: [], info: [], show: [] };
  const dialogState = { openId: null, opened: [], closed: 0, prompts: [], confirms: [], promptAnswers: [], confirmAnswers: [] };
  const secretsMap = new Map();
  const secretsCalls = { get: [], set: [], delete: [], available: 0 };
  const serverCalls = { request: [], pair: 0 };
  const appServiceCalls = { getRemote: 0, setRemote: [], start: 0 };
  const storeValues = new Map();
  const storeWrites = [];
  const editors = [];
  const contributions = [];
  const captured = {};
  let nowMs = options.nowMs || 1700000000000;
  let localInfo = options.localInfo || { pid: 1, urls: ['https://tunnel.example'] };
  let pairCode = options.pairCode || { code: 'PAIR-CODE-1', expiresIn: 120 };

  const services = {
    Http: {
      async FetchAsync(request) {
        httpRequests.push(request);
        return httpHandler(request);
      },
    },
    Secrets: {
      Available() {
        secretsCalls.available += 1;
        return options.secretsAvailable !== false;
      },
      async GetAsync(key) {
        secretsCalls.get.push(key);
        return secretsMap.has(key) ? secretsMap.get(key) : null;
      },
      async SetAsync(key, value) {
        secretsCalls.set.push([key, value]);
        if (options.setSecretFails) return false;
        secretsMap.set(key, value);
        return true;
      },
      async DeleteAsync(key) {
        secretsCalls.delete.push(key);
        secretsMap.delete(key);
        return true;
      },
    },
    Server: {
      async RequestAsync(method, requestPath, body, requestOptions) {
        serverCalls.request.push({ method, path: requestPath, body, options: requestOptions });
        if (requestPath === 'local:/api/info') {
          const info = typeof localInfo === 'function' ? localInfo() : localInfo;
          return jsonResponse(info);
        }
        if (requestPath === 'local:/api/pair') {
          const raw = typeof pairCode === 'function' ? pairCode() : pairCode;
          return jsonResponse(raw);
        }
        return jsonResponse({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404);
      },
      async PairAsync() {
        serverCalls.pair += 1;
        if (options.pairAsyncThrows) throw new Error('pair failed');
        return typeof pairCode === 'function' ? pairCode() : pairCode;
      },
    },
    Qr: {
      Encode(text) {
        qrInputs.push(text);
        return { size: 21, modules: new Array(441).fill(false), icon: 'dsh-qr-icon' };
      },
    },
    Dialog: {
      Open(id) {
        dialogState.openId = id;
        dialogState.opened.push(id);
      },
      Close() {
        dialogState.openId = null;
        dialogState.closed += 1;
      },
      IsOpen(id) {
        return dialogState.openId === id;
      },
      AnyOpen() {
        return dialogState.openId != null;
      },
      async ConfirmAsync(opts) {
        dialogState.confirms.push(opts);
        return dialogState.confirmAnswers.length ? dialogState.confirmAnswers.shift() : false;
      },
      async PromptAsync(opts) {
        dialogState.prompts.push(opts);
        return dialogState.promptAnswers.length ? dialogState.promptAnswers.shift() : null;
      },
      async AlertAsync() {},
      async SelectAsync() {
        return null;
      },
    },
    Toast: {
      Show(spec) {
        toasts.show.push(spec);
        return { Dismiss() {}, Update() {} };
      },
      Info(title, description) {
        toasts.info.push([title, description]);
        return { Dismiss() {}, Update() {} };
      },
      Success(title, description) {
        toasts.success.push([title, description]);
        return { Dismiss() {}, Update() {} };
      },
      Error(title, description) {
        toasts.error.push([title, description]);
        return { Dismiss() {}, Update() {} };
      },
    },
    System: {
      CopyText(text) {
        if (options.copyFails) throw new Error('copy failed');
        copied.push(text);
      },
      ClipboardTextAsync: async () => null,
      ClipboardImageAsync: async () => null,
      OpenExternal() {},
      Reveal() {},
      Now() {
        return nowMs;
      },
      UtcOffset() {
        return 0;
      },
      FreePort() {
        return 12345;
      },
      RandomId() {
        return '00000000-0000-4000-8000-000000000000';
      },
      OpenPath() {
        return true;
      },
    },
    Layout: {
      OpenSettings(id) {
        settingsOpened.push(id);
      },
    },
    Store: {
      Value(name, defaultValue) {
        if (!storeValues.has(name)) {
          const signal = makeSignal();
          let current = defaultValue;
          let version = 0;
          storeValues.set(name, {
            Get() {
              return current;
            },
            Set(next) {
              current = next;
              version += 1;
              storeWrites.push({ name, value: next });
              signal.Fire(next);
            },
            Version() {
              return version;
            },
            Changed: signal,
          });
        }
        return storeValues.get(name);
      },
      SessionValue(name, defaultValue) {
        return this.Value(name, defaultValue);
      },
      Memory(name, initial) {
        return this.Value(name, initial);
      },
    },
    Contracts: {
      Use(id) {
        return {
          State() {
            return options.appServiceState || 'active';
          },
          Get() {
            return {
              getRemote: async () => {
                appServiceCalls.getRemote += 1;
                if (options.getRemote) return options.getRemote();
                return { ok: true, enabled: options.remoteEnabled === true };
              },
              setRemote: async (enabled) => {
                appServiceCalls.setRemote.push(enabled);
                return { ok: true };
              },
              startService: async () => {
                appServiceCalls.start += 1;
                return { ok: true };
              },
            };
          },
          Generation() {
            return 1;
          },
          Changed: makeSignal(),
        };
      },
      Provide() {
        return { Withdraw() {}, Refresh() {} };
      },
      Summary() {
        return {};
      },
      List() {
        return [];
      },
      RegistryChanged() {
        return makeSignal();
      },
    },
  };

  const disposing = makeSignal();
  const ctx = {
    CreateSignal: () => makeSignal(),
    CreateEditor(initial) {
      const editor = makeEditor(initial);
      editors.push(editor);
      return editor;
    },
    GetService(name) {
      if (!Object.prototype.hasOwnProperty.call(services, name)) {
        throw new Error(`unexpected service: ${name}`);
      }
      return services[name];
    },
    AddTitlebarItem(spec) {
      captured.titlebar = spec;
      const contribution = { kind: 'titlebar', refreshed: 0, Refresh() { this.refreshed += 1; }, Withdraw() {} };
      contributions.push(contribution);
      return contribution;
    },
    AddCommand(spec) {
      captured.command = spec;
      const contribution = { kind: 'command', refreshed: 0, Refresh() { this.refreshed += 1; }, Withdraw() {} };
      contributions.push(contribution);
      return contribution;
    },
    AddSettingsPage(spec) {
      captured.settings = spec;
      const contribution = { kind: 'settings', refreshed: 0, Refresh() { this.refreshed += 1; }, Withdraw() {} };
      contributions.push(contribution);
      return contribution;
    },
    AddDialog(spec) {
      captured.dialog = spec;
      const contribution = { kind: 'dialog', refreshed: 0, Refresh() { this.refreshed += 1; }, Withdraw() {} };
      contributions.push(contribution);
      return contribution;
    },
    Disposing: disposing,
  };

  const view = {
    dark: false,
    reducedMotion: false,
    Memo(key, version, build) {
      return build();
    },
    Handler(callback) {
      return callback;
    },
  };

  return {
    ctx,
    view,
    captured,
    editors,
    contributions,
    disposing,
    httpRequests,
    serverCalls,
    secretsMap,
    secretsCalls,
    appServiceCalls,
    storeValues,
    storeWrites,
    settingsOpened,
    copied,
    qrInputs,
    toasts,
    dialogState,
    setHttpHandler(handler) {
      httpHandler = handler;
    },
    setLocalInfo(info) {
      localInfo = info;
    },
    setPairCode(code) {
      pairCode = code;
    },
    setNow(value) {
      nowMs = value;
    },
    now() {
      return nowMs;
    },
  };
}

function loadInit(harness) {
  let windowSetup = null;
  const pluginMock = {
    contract: '1.22',
    defineWindow(setup) {
      windowSetup = setup;
      return { half: 'window' };
    },
    defineApp() {
      throw new Error('app setup must not be called when loading init.js');
    },
  };
  const uiMock = createUiMock();
  const taskMock = createTaskMock();
  const exported = loadPluginSource(path.join(PLUGIN_ROOT, 'init.js'), pluginMock, uiMock, taskMock.task);
  assert.deepEqual(exported, { half: 'window' });
  assert.equal(typeof windowSetup, 'function');
  windowSetup(harness.ctx);
  return { taskMock, uiMock };
}

function makeLoginHttpHandler(harness, extra = null) {
  return async (request) => {
    const url = new URL(request.url);
    if (url.origin !== 'https://srv.example') return jsonResponse({}, 404);
    if (request.method === 'POST' && url.pathname === '/api/v1/auth/login') {
      return jsonResponse({
        token: 'tok-123',
        expiresAt: harness.now() + 30 * DAY_MS,
        account: 'user@example.com',
        profile: { displayName: 'User' },
        isAdmin: false,
      });
    }
    if (request.method === 'POST' && url.pathname === '/api/v1/auth/logout') {
      return jsonResponse({ status: 'ok' });
    }
    if (extra) {
      const handled = await extra(request, url);
      if (handled) return handled;
    }
    return jsonResponse({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404);
  };
}

async function loginViaSettings(harness, taskMock) {
  harness.editors[0].SetText('https://srv.example/');
  harness.editors[1].SetText('user@example.com');
  harness.editors[2].SetText('pw-secret');
  const tree = harness.captured.settings.render(harness.view, {});
  const loginButton = findByKey(tree, 'dsh-login');
  assert.ok(loginButton, 'login button must exist');
  await loginButton.props.onPress({ kind: 'press' });
  await taskMock.flush();
}

test('init.js registers titlebar, command, settings page and dialog and renders logged-out states', async () => {
  const harness = createInitHarness();
  const { taskMock } = loadInit(harness);
  await taskMock.flush();

  assert.equal(harness.captured.titlebar.id, 'dsh-remote-titlebar');
  assert.equal(harness.captured.titlebar.alwaysInTitlebar, true);
  assert.equal(harness.captured.command.id, 'open');
  assert.equal(harness.captured.command.slash.name, 'dsh-remote');
  assert.equal(harness.captured.settings.id, 'dsh-remote-manager');
  assert.equal(harness.captured.dialog.id, 'dsh-remote-dialog');
  assert.equal(harness.captured.dialog.size, 'large');

  const titlebarView = harness.captured.titlebar.show();
  assert.equal(titlebarView.label, 'DSH');
  assert.equal(titlebarView.title, 'DSH Remote 管理');
  assert.equal(typeof titlebarView.busy, 'boolean');
  harness.captured.titlebar.run();
  assert.equal(harness.dialogState.opened[0], 'dsh-remote-dialog');
  harness.captured.command.run();
  assert.equal(harness.dialogState.opened[1], 'dsh-remote-dialog');

  // Settings page: native settings list + framed inline login card, no duplicate page heading.
  const settingsTree = harness.captured.settings.render(harness.view, {});
  const settingsText = textOf(settingsTree);
  assert.ok(settingsText.includes('当前未登录'));
  assert.ok(settingsText.includes('账号与连接'));
  const settingsRoot = findByKey(settingsTree, 'dsh-remote-settings-page');
  assert.ok(settingsRoot);
  assert.equal(settingsRoot.props.pad, 6);
  const settingsList = findAll(settingsTree, (node) => node.type === 'settingsList')[0];
  assert.ok(settingsList);
  assert.equal(settingsList.props.title, '账号与连接');
  assert.equal(findAll(settingsTree, (node) => node.type === 'collapsible').length, 0);
  const settingsLoginCard = findByKey(settingsTree, 'dsh-login-card');
  assert.ok(settingsLoginCard);
  assert.equal(settingsLoginCard.type, 'frame');
  assert.equal(settingsLoginCard.props.border, 'border-weak');
  assert.equal(settingsLoginCard.props.radius, 12);
  const fields = findAll(settingsTree, (node) => node.type === 'field');
  assert.equal(fields.length, 3);
  assert.equal(fields[0].props.dir, 'ltr');
  assert.equal(fields[0].props.icon, 'globe');
  assert.equal(fields[2].props.secure, true);
  assert.equal(fields[2].props.editor, harness.editors[2]);
  assert.ok('placeholder' in fields[2].props);
  assert.equal(fields[2].props.editor.Text(), '');

  // Dialog logged-out: inline login card inside the dialog, with no forced detour to settings.
  const dialogTree = harness.captured.dialog.render(harness.view, { data: undefined });
  const dialogText = textOf(dialogTree);
  assert.ok(dialogText.includes('连接自建 DSH Remote 服务端'));
  const dialogRoot = findByKey(dialogTree, 'dsh-remote-dialog-body');
  assert.ok(dialogRoot);
  assert.equal(dialogRoot.props.h, 'full');
  assert.equal(dialogRoot.props.pad, undefined);
  const header = findAll(dialogTree, (node) => node.type === 'dialogHeader')[0];
  assert.ok(header);
  assert.equal(header.props.title, 'DSH Remote 管理');
  assert.equal(header.props.badge, '未登录');
  const scroll = findByKey(dialogTree, 'dsh-dialog-scroll');
  assert.ok(scroll);
  assert.equal(scroll.props.scrollY, true);
  assert.equal(scroll.props.grow, 1);
  assert.equal(scroll.props.minH, 0);
  const dialogCard = findByKey(dialogTree, 'dsh-dialog-login-card');
  assert.ok(dialogCard);
  assert.equal(dialogCard.type, 'frame');
  assert.equal(dialogCard.props.fill, 'surface-1');
  assert.equal(dialogCard.props.border, 'border-weak');
  assert.equal(dialogCard.props.radius, 12);
  const dialogFields = findAll(dialogTree, (node) => node.type === 'field');
  assert.equal(dialogFields.length, 3);
  assert.equal(dialogFields[0].props.key, 'dsh-server-url');
  assert.equal(dialogFields[0].props.size, 'large');
  assert.equal(dialogFields[0].props.icon, 'globe');
  assert.equal(dialogFields[0].props.dir, 'ltr');
  assert.equal(dialogFields[1].props.size, 'large');
  assert.equal(dialogFields[2].props.size, 'large');
  assert.equal(dialogFields[2].props.secure, true);
  assert.equal(dialogFields[2].props.editor, harness.editors[2]);
  assert.equal(findAll(dialogTree, (node) => node.type === 'tabs').length, 0);
  const goSettings = findAll(dialogTree, (node) => node.type === 'button' && node.props.key === 'dsh-go-settings')[0];
  assert.ok(goSettings);
  assert.equal(goSettings.props.variant, 'ghost');
  goSettings.props.onPress({ kind: 'press' });
  assert.equal(harness.dialogState.closed, 1);
  assert.deepEqual(harness.settingsOpened, ['dsh-remote-manager']);
  assert.ok(harness.contributions.every((contribution) => contribution.refreshed >= 1));
});

test('settings login stores token only in Secrets, clears password, shows session; logout clears it', async () => {
  const harness = createInitHarness();
  harness.setHttpHandler(makeLoginHttpHandler(harness));
  const { taskMock } = loadInit(harness);
  await taskMock.flush();

  await loginViaSettings(harness, taskMock);
  assert.equal(harness.httpRequests[0].url, 'https://srv.example/api/v1/auth/login');
  assert.equal(harness.httpRequests[0].method, 'POST');
  assert.deepEqual(harness.httpRequests[0].json, {
    email: 'user@example.com',
    password: 'pw-secret',
    rememberDevice: true,
  });
  assert.deepEqual(harness.secretsCalls.set[0], ['session_token', 'tok-123']);
  assert.equal(harness.secretsMap.get('session_token'), 'tok-123');
  assert.equal(harness.editors[2].Text(), '', 'password input must be cleared after successful login');
  assert.equal(harness.editors[0].Text(), 'https://srv.example');

  const storedConfig = harness.storeValues.get('config').Get();
  assert.equal(storedConfig.serverUrl, 'https://srv.example');
  assert.equal(storedConfig.account, 'user@example.com');
  assert.ok(storedConfig.expiresAt > harness.now());
  const serializedStore = JSON.stringify(harness.storeWrites);
  assert.ok(!serializedStore.includes('tok-123'));
  assert.ok(!serializedStore.includes('pw-secret'));
  assert.ok(!serializedStore.includes('session_token'));

  const settingsTree = harness.captured.settings.render(harness.view, {});
  const settingsText = textOf(settingsTree);
  assert.ok(settingsText.includes('已登录：user@example.com'));
  assert.ok(settingsText.includes('退出登录'));
  assert.ok(settingsText.includes('过期时间：'));
  assert.ok(settingsText.includes('已连接'));
  const collapsible = findByKey(settingsTree, 'dsh-relogin-collapsible');
  assert.ok(collapsible);
  assert.equal(collapsible.type, 'collapsible');
  assert.equal(collapsible.props.open, false);
  assert.equal(collapsible.props.title, '切换账号 / 重新登录');
  assert.equal(collapsible.props.icon, 'lock');
  assert.equal(findAll(settingsTree, (node) => node.type === 'field').length, 0);

  const dialogTree = harness.captured.dialog.render(harness.view, { data: undefined });
  const dialogText = textOf(dialogTree);
  assert.ok(dialogText.includes('一键防蹭扫码'));
  assert.ok(dialogText.includes('设备与隧道'));
  assert.ok(dialogText.includes('开启防蹭扫码'));
  const tabs = findByKey(dialogTree, 'dsh-dialog-tabs');
  assert.ok(tabs);
  assert.equal(tabs.type, 'tabs');
  assert.equal(tabs.props.value, 'pair');
  assert.equal(tabs.props.variant, 'pill');
  assert.deepEqual(tabs.props.items.map((item) => item.id), ['pair', 'management']);
  assert.equal(tabs.props.items[0].icon, 'outline-pair');
  assert.equal(tabs.props.items[1].icon, 'monitor');
  assert.equal(tabs.props.items[1].badge, undefined);
  const gear = findByKey(dialogTree, 'dsh-open-settings');
  assert.ok(gear);
  assert.equal(gear.type, 'iconButton');
  assert.equal(gear.props.icon, 'settings-gear');
  assert.equal(gear.props.variant, 'ghost');
  assert.ok(findByKey(dialogTree, 'dsh-dialog-divider'));

  const logoutButton = findByKey(settingsTree, 'dsh-logout');
  await logoutButton.props.onPress({ kind: 'press' });
  await taskMock.flush();
  assert.ok(harness.secretsCalls.delete.includes('session_token'));
  assert.equal(harness.secretsMap.has('session_token'), false);
  assert.equal(harness.editors[2].Text(), '');
  assert.equal(harness.storeValues.get('config').Get().expiresAt, 0);
  assert.ok(harness.httpRequests.some((request) => request.method === 'POST' && request.url === 'https://srv.example/api/v1/auth/logout'));
  const loggedOutTree = harness.captured.settings.render(harness.view, {});
  assert.ok(textOf(loggedOutTree).includes('当前未登录'));
});

test('dialog inline login stays in main dialog and settings relogin collapsible toggles the form', async () => {
  const harness = createInitHarness();
  harness.setHttpHandler(makeLoginHttpHandler(harness));
  const { taskMock } = loadInit(harness);
  await taskMock.flush();

  harness.editors[0].SetText('https://srv.example/');
  harness.editors[1].SetText('user@example.com');
  harness.editors[2].SetText('pw-secret');
  let dialogTree = harness.captured.dialog.render(harness.view, { data: undefined });
  const inlineLogin = findByKey(dialogTree, 'dsh-login');
  assert.ok(inlineLogin);
  assert.equal(inlineLogin.props.variant, 'primary');
  await inlineLogin.props.onPress({ kind: 'press' });
  await taskMock.flush();
  assert.equal(harness.settingsOpened.length, 0, 'inline login must stay in the main dialog');
  assert.equal(harness.dialogState.closed, 0);
  assert.equal(harness.secretsMap.get('session_token'), 'tok-123');
  assert.equal(harness.editors[2].Text(), '');

  dialogTree = harness.captured.dialog.render(harness.view, { data: undefined });
  assert.equal(findAll(dialogTree, (node) => node.type === 'field').length, 0);
  const tabs = findByKey(dialogTree, 'dsh-dialog-tabs');
  assert.ok(tabs);
  assert.equal(tabs.props.value, 'pair');
  assert.ok(textOf(dialogTree).includes('开启防蹭扫码'));

  const gear = findByKey(dialogTree, 'dsh-open-settings');
  assert.ok(gear);
  gear.props.onPress({ kind: 'press' });
  assert.equal(harness.dialogState.closed >= 1, true);
  assert.deepEqual(harness.settingsOpened, ['dsh-remote-manager']);

  // Logged-in settings page collapses the relogin form; expanding makes it operable again.
  let settingsTree = harness.captured.settings.render(harness.view, {});
  let relogin = findByKey(settingsTree, 'dsh-relogin-collapsible');
  assert.ok(relogin);
  assert.equal(relogin.props.open, false);
  assert.equal(findAll(settingsTree, (node) => node.type === 'field').length, 0);
  relogin.props.onToggle({ kind: 'change', open: true });
  settingsTree = harness.captured.settings.render(harness.view, {});
  relogin = findByKey(settingsTree, 'dsh-relogin-collapsible');
  assert.equal(relogin.props.open, true);
  const expandedFields = findAll(settingsTree, (node) => node.type === 'field');
  assert.equal(expandedFields.length, 3);
  assert.equal(expandedFields[0].props.icon, 'globe');
  assert.equal(expandedFields[2].props.secure, true);
  harness.editors[1].SetText('other@example.com');
  harness.editors[2].SetText('pw-secret-2');
  const reloginButton = findByKey(settingsTree, 'dsh-login');
  assert.ok(reloginButton);
  await reloginButton.props.onPress({ kind: 'press' });
  await taskMock.flush();
  assert.equal(harness.editors[2].Text(), '');
  assert.equal(harness.secretsMap.get('session_token'), 'tok-123');
  assert.equal(harness.storeValues.get('config').Get().account, 'other@example.com');

  // Successful relogin collapses the section again; toggling closed keeps the form hidden.
  settingsTree = harness.captured.settings.render(harness.view, {});
  relogin = findByKey(settingsTree, 'dsh-relogin-collapsible');
  assert.equal(relogin.props.open, false);
  relogin.props.onToggle({ kind: 'change', open: true });
  settingsTree = harness.captured.settings.render(harness.view, {});
  relogin = findByKey(settingsTree, 'dsh-relogin-collapsible');
  assert.equal(relogin.props.open, true);
  relogin.props.onToggle({ kind: 'change', open: false });
  settingsTree = harness.captured.settings.render(harness.view, {});
  assert.equal(findByKey(settingsTree, 'dsh-relogin-collapsible').props.open, false);
  assert.equal(findAll(settingsTree, (node) => node.type === 'field').length, 0);
});

test('login validation errors never echo password and do not persist secrets', async () => {
  const harness = createInitHarness();
  harness.setHttpHandler(makeLoginHttpHandler(harness));
  const { taskMock } = loadInit(harness);
  await taskMock.flush();

  harness.editors[0].SetText('https://srv.example');
  harness.editors[1].SetText('user@example.com');
  harness.editors[2].SetText('pw-secret');
  harness.setHttpHandler(async (request) => {
    if (request.url.endsWith('/api/v1/auth/login')) {
      return {
        ok: false,
        status: 401,
        headers: {},
        text: '',
        json: { error: { code: 'AUTH_INVALID', message: 'bad pw-secret' } },
      };
    }
    return jsonResponse({});
  });
  const tree = harness.captured.settings.render(harness.view, {});
  await findByKey(tree, 'dsh-login').props.onPress({ kind: 'press' });
  await taskMock.flush();
  assert.equal(harness.secretsCalls.set.length, 0);
  const errorTree = harness.captured.settings.render(harness.view, {});
  const errorText = textOf(errorTree);
  assert.ok(errorText.includes('账号或密码错误'));
  assert.ok(!errorText.includes('pw-secret'));
  assert.ok(!JSON.stringify(harness.toasts).includes('pw-secret'));
});

test('dialog one-click pairing renders QR, copies link, closes gate and supports management actions', async () => {
  const harness = createInitHarness();
  harness.setHttpHandler(makeLoginHttpHandler(harness, async (request, url) => {
    if (url.pathname === OPEN_TUNNEL_PATH && request.method === 'GET') {
      return jsonResponse({
        enabled: true,
        host: 'ot.example',
        publicUrl: 'https://ot.example',
        configured: true,
        adminConfigured: true,
        registration: { open: false, expiresAt: null, remainingMs: 120000, remaining: 1, remainingUses: 1, maxRegistrations: 1, durationMinutes: 2 },
        stats: { available: true, tunnels: 1, deleted: 0, bridgesAttached: 0, tunnelConnections: 1, jobsPending: 0, jobsFailed: 0 },
        tunnels: [{
          id: 'tunnel-1',
          hostname: 'tunnel1.ot.example',
          status: 'online',
          createdAt: '2026-12-19T00:00:00.000Z',
          certExpiresAt: '2027-03-19T00:00:00.000Z',
          disabled: false,
          disabledAt: null,
          activeBridges: 1,
          name: 'Home',
          online: true,
        }],
        activeBridges: 0,
      });
    }
    if (url.pathname === `${OPEN_TUNNEL_PATH}/registration` && request.method === 'POST') {
      return jsonResponse({
        registration: request.json.open
          ? { open: true, expiresAt: harness.now() + 120000, remainingMs: 120000, remaining: 1, remainingUses: 1, maxRegistrations: 1, durationMinutes: 2 }
          : { open: false, expiresAt: null, remainingMs: 0, remaining: 0, remainingUses: 0, maxRegistrations: 0, durationMinutes: 0 },
      });
    }
    if (url.pathname === '/api/v1/host/manage/devices' && request.method === 'GET') {
      return jsonResponse({
        items: [{
          deviceId: 'device-1',
          name: 'Laptop',
          role: 'host',
          platform: 'win32',
          identityKey: 'abc',
          clientVersion: '0.7.0',
          membershipId: 'account:x',
          online: true,
          lastSeenAt: harness.now(),
        }],
        serverUrl: 'https://srv.example',
        transport: 'webrtc',
      });
    }
    if (url.pathname === '/api/v1/host/manage/devices/device-1' && request.method === 'PATCH') {
      return jsonResponse({ name: request.json.name });
    }
    if (url.pathname === `${OPEN_TUNNEL_PATH}/tunnels/tunnel-1/disable` && request.method === 'POST') {
      return jsonResponse({ id: 'tunnel-1', disabled: true, disabledAt: harness.now(), activeBridges: 0 });
    }
    if (url.pathname === `${OPEN_TUNNEL_PATH}/tunnels/tunnel-1/name` && request.method === 'POST') {
      return jsonResponse({ id: 'tunnel-1', name: request.json.name });
    }
    if (url.pathname === `${OPEN_TUNNEL_PATH}/tunnels/tunnel-1` && request.method === 'DELETE') {
      return jsonResponse({ status: 'revoked', id: 'tunnel-1' });
    }
    return null;
  }));

  const { taskMock } = loadInit(harness);
  await taskMock.flush();
  await loginViaSettings(harness, taskMock);

  let dialogTree = harness.captured.dialog.render(harness.view, { data: undefined });
  assert.equal(
    findByKey(dialogTree, 'dsh-pair-emergency-close'),
    undefined,
    'idle state must not render the emergency close button',
  );
  assert.equal(findByKey(dialogTree, 'dsh-qr-card'), undefined);
  const idleStatusCard = findByKey(dialogTree, 'dsh-pair-status-card');
  assert.ok(idleStatusCard);
  assert.equal(idleStatusCard.type, 'frame');
  assert.equal(idleStatusCard.props.fill, 'surface-1');
  assert.equal(idleStatusCard.props.border, 'border-weak');
  assert.equal(idleStatusCard.props.radius, 12);
  const idlePill = findByKey(dialogTree, 'dsh-pair-state-pill');
  assert.ok(idlePill);
  assert.equal(idlePill.type, 'badge');
  assert.equal(idlePill.props.text, '防蹭已锁定');
  assert.equal(idlePill.props.variant, 'neutral');
  const startButton = findByKey(dialogTree, 'dsh-pair-start');
  assert.ok(startButton);
  assert.equal(startButton.props.variant, 'primary');
  assert.equal(startButton.props.icon, 'outline-pair');
  await startButton.props.onPress({ kind: 'press' });
  await taskMock.flush();

  const registrationOpen = harness.httpRequests.find(
    (request) => request.method === 'POST' && request.url === `https://srv.example${OPEN_TUNNEL_PATH}/registration`,
  );
  assert.ok(registrationOpen);
  assert.deepEqual(registrationOpen.json, { open: true, durationMinutes: 2, maxRegistrations: 1 });
  assert.equal(harness.serverCalls.pair, 1);

  dialogTree = harness.captured.dialog.render(harness.view, { data: undefined });
  assert.equal(harness.qrInputs.length, 1);
  assert.deepEqual(JSON.parse(harness.qrInputs[0]), {
    code: 'PAIR-CODE-1',
    urls: ['https://tunnel.example'],
  });
  assert.equal(
    findByKey(dialogTree, 'dsh-pair-status-card'),
    undefined,
    'QR ready state must hide the startup status card instead of stacking it above the QR',
  );
  assert.equal(findByKey(dialogTree, 'dsh-pair-loading-card'), undefined);
  const qrCard = findByKey(dialogTree, 'dsh-qr-card');
  assert.ok(qrCard);
  assert.equal(qrCard.type, 'frame');
  assert.equal(qrCard.props.fill, 'surface-1');
  assert.equal(qrCard.props.border, 'border-weak');
  assert.equal(qrCard.props.radius, 12);
  assert.equal(qrCard.props.pad, 14);
  assert.equal(qrCard.props.gap, 10);
  assert.equal(qrCard.props.align, 'center');
  assert.equal(findByKey(dialogTree, 'dsh-qr-frame'), undefined);
  const statePill = findByKey(qrCard, 'dsh-pair-state-pill');
  assert.ok(statePill);
  assert.equal(statePill.type, 'pill');
  assert.equal(statePill.props.text, '防蹭已开启');
  assert.equal(statePill.props.tone, 'warning');
  assert.equal(statePill.props.icon, 'shield');
  const emergency = findByKey(qrCard, 'dsh-pair-emergency-close');
  assert.ok(emergency);
  assert.equal(emergency.props.variant, 'outline');
  assert.equal(emergency.props.disabled, false);
  assert.equal(findByKey(dialogTree, 'dsh-pair-finish'), undefined);
  assert.equal(findByKey(dialogTree, 'dsh-pair-done'), undefined);
  assert.equal(findByKey(dialogTree, 'dsh-pair-start'), undefined);
  const whiteBox = findByKey(qrCard, 'dsh-qr-white');
  assert.ok(whiteBox);
  assert.equal(whiteBox.props.w, 240);
  assert.equal(whiteBox.props.h, 240);
  assert.equal(whiteBox.props.radius, 10);
  assert.equal(whiteBox.props.center, true);
  assert.equal(whiteBox.props.fill, '#ffffff');
  assert.equal(whiteBox.props.role, 'img');
  assert.equal(whiteBox.props.label, 'OpenCode 配对二维码');
  const qrIcon = findAll(qrCard, (node) => node.type === 'icon' && node.name === 'dsh-qr-icon')[0];
  assert.ok(qrIcon);
  assert.equal(qrIcon.props.size, 240);
  assert.equal(qrIcon.props.color, '#000000');
  const progress = findByKey(qrCard, 'dsh-pair-progress');
  assert.ok(progress);
  assert.equal(progress.type, 'progressBar');
  assert.equal(progress.props.value, 120);
  assert.equal(progress.props.max, 120);
  assert.equal(progress.props.tone, 'accent');
  assert.equal(progress.props.height, 4);
  assert.ok(textOf(qrCard).includes('二维码有效期：'));
  const urlBox = findByKey(qrCard, 'dsh-pair-connect-url-box');
  assert.ok(urlBox);
  assert.equal(urlBox.type, 'frame');
  assert.equal(urlBox.props.help, 'https://tunnel.example/auth/connect/PAIR-CODE-1');
  const urlText = findByKey(qrCard, 'dsh-pair-connect-url');
  assert.ok(urlText);
  assert.equal(urlText.props.mono, true);
  assert.equal(urlText.props.truncate, true);
  assert.equal(urlText.props.wrap, undefined);
  const refreshButton = findByKey(qrCard, 'dsh-pair-refresh');
  assert.ok(refreshButton);
  assert.equal(refreshButton.props.variant, 'ghost');
  assert.equal(refreshButton.props.icon, 'refresh');
  assert.equal(findByKey(qrCard, 'dsh-pair-ready-actions').props.wrap, undefined);

  let copyButton = findByKey(qrCard, 'dsh-pair-copy-link');
  assert.ok(copyButton);
  assert.equal(copyButton.props.icon, 'copy');
  copyButton.props.onPress({ kind: 'press' });
  assert.deepEqual(harness.copied, ['https://tunnel.example/auth/connect/PAIR-CODE-1']);
  dialogTree = harness.captured.dialog.render(harness.view, { data: undefined });
  copyButton = findByKey(dialogTree, 'dsh-pair-copy-link');
  assert.ok(copyButton);
  assert.equal(copyButton.props.icon, 'check');
  assert.equal(copyButton.props.text, '已复制配对链接');

  const readyEmergency = findByKey(dialogTree, 'dsh-pair-emergency-close');
  assert.ok(readyEmergency);
  await readyEmergency.props.onPress({ kind: 'press' });
  await taskMock.flush();
  const registrationClose = harness.httpRequests.find(
    (request) => request.method === 'POST'
      && request.url === `https://srv.example${OPEN_TUNNEL_PATH}/registration`
      && request.json.open === false,
  );
  assert.ok(registrationClose);
  assert.ok(harness.toasts.success.some(([title]) => title === '防蹭窗口已关闭'));
  dialogTree = harness.captured.dialog.render(harness.view, { data: undefined });
  assert.equal(findByKey(dialogTree, 'dsh-qr-card'), undefined, 'closing the gate returns to the idle startup card');
  assert.ok(findByKey(dialogTree, 'dsh-pair-status-card'));
  assert.equal(findByKey(dialogTree, 'dsh-pair-emergency-close'), undefined);
  const restoredStart = findByKey(dialogTree, 'dsh-pair-start');
  assert.ok(restoredStart);
  assert.equal(restoredStart.props.text, '开启防蹭扫码');

  harness.captured.titlebar.run();
  dialogTree = harness.captured.dialog.render(harness.view, { data: undefined });
  let tabs = findByKey(dialogTree, 'dsh-dialog-tabs');
  assert.ok(tabs);
  assert.equal(tabs.type, 'tabs');
  assert.equal(tabs.props.value, 'pair');
  await tabs.props.onChange({ kind: 'change', value: 'management' });
  await taskMock.flush();
  dialogTree = harness.captured.dialog.render(harness.view, { data: undefined });
  tabs = findByKey(dialogTree, 'dsh-dialog-tabs');
  assert.equal(tabs.props.value, 'management');
  assert.equal(tabs.props.items[1].badge, '2');
  const managementText = textOf(dialogTree);
  assert.ok(managementText.includes('OpenTunnel 1 · DSH 设备 1'));
  assert.ok(managementText.includes('Laptop'));
  assert.ok(managementText.includes('tunnel1.ot.example'));
  assert.ok(managementText.includes('Host'));
  assert.ok(managementText.includes('win32'));
  assert.ok(!managementText.includes('设备 ID'));
  assert.ok(!managementText.includes('ID：tunnel-1'));

  const toggleSwitch = findByKey(dialogTree, 'dsh-tunnel-toggle-tunnel-1');
  assert.ok(toggleSwitch);
  assert.equal(toggleSwitch.type, 'switch');
  assert.equal(toggleSwitch.props.checked, true);
  assert.equal(toggleSwitch.props.disabled, false);
  await toggleSwitch.props.onChange({ kind: 'change', checked: false });
  await taskMock.flush();
  assert.ok(harness.httpRequests.some((request) => request.method === 'POST'
    && request.url === `https://srv.example${OPEN_TUNNEL_PATH}/tunnels/tunnel-1/disable`));

  harness.dialogState.promptAnswers.push('Desk Mac');
  dialogTree = harness.captured.dialog.render(harness.view, { data: undefined });
  const renameTunnelButton = findByKey(dialogTree, 'dsh-tunnel-rename-tunnel-1');
  assert.ok(renameTunnelButton);
  assert.equal(renameTunnelButton.type, 'iconButton');
  assert.equal(renameTunnelButton.props.icon, 'pencil-line');
  assert.equal(renameTunnelButton.props.variant, 'ghost');
  await renameTunnelButton.props.onPress({ kind: 'press' });
  await taskMock.flush();
  assert.ok(harness.httpRequests.some((request) => request.method === 'POST'
    && request.url === `https://srv.example${OPEN_TUNNEL_PATH}/tunnels/tunnel-1/name`
    && request.json.name === 'Desk Mac'));

  harness.dialogState.confirmAnswers.push(true);
  dialogTree = harness.captured.dialog.render(harness.view, { data: undefined });
  const deleteTunnelButton = findByKey(dialogTree, 'dsh-tunnel-delete-tunnel-1');
  assert.ok(deleteTunnelButton);
  assert.equal(deleteTunnelButton.type, 'iconButton');
  assert.equal(deleteTunnelButton.props.icon, 'trash');
  assert.equal(deleteTunnelButton.props.color, 'status-danger');
  await deleteTunnelButton.props.onPress({ kind: 'press' });
  await taskMock.flush();
  assert.ok(harness.httpRequests.some((request) => request.method === 'DELETE'
    && request.url === `https://srv.example${OPEN_TUNNEL_PATH}/tunnels/tunnel-1`));

  harness.dialogState.promptAnswers.push('New Laptop');
  dialogTree = harness.captured.dialog.render(harness.view, { data: undefined });
  const renameDeviceButton = findByKey(dialogTree, 'dsh-device-rename-device-1');
  assert.ok(renameDeviceButton);
  assert.equal(renameDeviceButton.type, 'iconButton');
  assert.equal(renameDeviceButton.props.icon, 'pencil-line');
  await renameDeviceButton.props.onPress({ kind: 'press' });
  await taskMock.flush();
  assert.ok(harness.httpRequests.some((request) => request.method === 'PATCH'
    && request.url === 'https://srv.example/api/v1/host/manage/devices/device-1'
    && request.json.name === 'New Laptop'));

  harness.dialogState.confirmAnswers.push(true);
  dialogTree = harness.captured.dialog.render(harness.view, { data: undefined });
  const deleteDeviceButton = findByKey(dialogTree, 'dsh-device-delete-device-1');
  assert.ok(deleteDeviceButton);
  assert.equal(deleteDeviceButton.type, 'iconButton');
  assert.equal(deleteDeviceButton.props.icon, 'trash');
  assert.equal(deleteDeviceButton.props.color, 'status-danger');
  await deleteDeviceButton.props.onPress({ kind: 'press' });
  await taskMock.flush();
  assert.ok(harness.httpRequests.some((request) => request.method === 'DELETE'
    && request.url === 'https://srv.example/api/v1/host/manage/devices/device-1'));

  harness.captured.dialog.onDismiss();
  harness.disposing.Fire('quit');
  await taskMock.flush();
});

test('pairing tab replaces the startup card with a compact loading card during startup', async () => {
  const harness = createInitHarness();
  let releaseGateOpen = null;
  let gateOpen = false;
  const gateOpenDeferred = new Promise((resolve) => {
    releaseGateOpen = resolve;
  });
  harness.setHttpHandler(makeLoginHttpHandler(harness, async (request, url) => {
    if (url.pathname === OPEN_TUNNEL_PATH && request.method === 'GET') {
      return jsonResponse({ enabled: true, registration: { open: gateOpen }, tunnels: [], activeBridges: 0 });
    }
    if (url.pathname === `${OPEN_TUNNEL_PATH}/registration` && request.method === 'POST') {
      if (request.json.open === true) {
        await gateOpenDeferred;
        gateOpen = true;
        return jsonResponse({ registration: { open: true, expiresAt: harness.now() + 120000 } });
      }
      gateOpen = false;
      return jsonResponse({ registration: { open: false } });
    }
    return null;
  }));
  const { taskMock } = loadInit(harness);
  await taskMock.flush();
  await loginViaSettings(harness, taskMock);

  let dialogTree = harness.captured.dialog.render(harness.view, { data: undefined });
  assert.ok(findByKey(dialogTree, 'dsh-pair-status-card'));
  assert.equal(findByKey(dialogTree, 'dsh-pair-loading-card'), undefined);

  const startButton = findByKey(dialogTree, 'dsh-pair-start');
  assert.ok(startButton);
  const pressPromise = startButton.props.onPress({ kind: 'press' });

  // Immediately after the click, the startup card is replaced by the compact loading card.
  dialogTree = harness.captured.dialog.render(harness.view, { data: undefined });
  assert.equal(
    findByKey(dialogTree, 'dsh-pair-status-card'),
    undefined,
    'loading state must hide the startup status card',
  );
  assert.equal(findByKey(dialogTree, 'dsh-qr-card'), undefined);
  const initialLoadingCard = findByKey(dialogTree, 'dsh-pair-loading-card');
  assert.ok(initialLoadingCard);
  assert.equal(findByKey(initialLoadingCard, 'dsh-pair-emergency-close'), undefined);

  await waitUntil(() => !!findByKey(
    harness.captured.dialog.render(harness.view, { data: undefined }),
    'dsh-pair-emergency-close',
  ));

  dialogTree = harness.captured.dialog.render(harness.view, { data: undefined });
  assert.equal(findByKey(dialogTree, 'dsh-pair-status-card'), undefined);
  assert.equal(findByKey(dialogTree, 'dsh-qr-card'), undefined);
  const loadingCard = findByKey(dialogTree, 'dsh-pair-loading-card');
  assert.ok(loadingCard);
  assert.equal(loadingCard.type, 'frame');
  assert.equal(loadingCard.props.fill, 'surface-1');
  assert.equal(loadingCard.props.border, 'border-weak');
  assert.equal(loadingCard.props.radius, 12);
  assert.ok(findByKey(loadingCard, 'dsh-pair-status-title'));
  assert.equal(findAll(loadingCard, (node) => node.type === 'loader').length, 1);
  const cancelClose = findByKey(loadingCard, 'dsh-pair-emergency-close');
  assert.ok(cancelClose);
  assert.equal(cancelClose.props.text, '取消并关闭防蹭');
  assert.equal(cancelClose.props.variant, 'outline');
  assert.equal(cancelClose.props.disabled, false);

  releaseGateOpen();
  await pressPromise;
  await taskMock.flush();

  dialogTree = harness.captured.dialog.render(harness.view, { data: undefined });
  assert.equal(findByKey(dialogTree, 'dsh-pair-loading-card'), undefined);
  assert.equal(findByKey(dialogTree, 'dsh-pair-status-card'), undefined);
  assert.ok(findByKey(dialogTree, 'dsh-qr-card'));
  harness.disposing.Fire('quit');
  await taskMock.flush();
});

test('auto-closed QR card offers re-open and return buttons that restore the idle startup card', async () => {
  const harness = createInitHarness();
  let gateOpen = false;
  let closeRequests = 0;
  harness.setHttpHandler(makeLoginHttpHandler(harness, async (request, url) => {
    if (url.pathname === OPEN_TUNNEL_PATH && request.method === 'GET') {
      return jsonResponse({ enabled: true, registration: { open: gateOpen }, tunnels: [], activeBridges: 0 });
    }
    if (url.pathname === `${OPEN_TUNNEL_PATH}/registration` && request.method === 'POST') {
      if (request.json.open === true) {
        gateOpen = true;
        return jsonResponse({ registration: { open: true, expiresAt: harness.now() + 120000 } });
      }
      closeRequests += 1;
      gateOpen = false;
      return jsonResponse({ registration: { open: false } });
    }
    return null;
  }));
  const { taskMock } = loadInit(harness);
  await taskMock.flush();
  await loginViaSettings(harness, taskMock);

  let dialogTree = harness.captured.dialog.render(harness.view, { data: undefined });
  await findByKey(dialogTree, 'dsh-pair-start').props.onPress({ kind: 'press' });
  await taskMock.flush();
  dialogTree = harness.captured.dialog.render(harness.view, { data: undefined });
  assert.equal(findByKey(dialogTree, 'dsh-pair-status-card'), undefined);
  assert.ok(findByKey(dialogTree, 'dsh-qr-card'));

  // Simulate the server auto-closing the gate window while the QR is displayed.
  gateOpen = false;
  taskMock.fireDelays(2);
  await waitUntil(() => !!findByKey(
    harness.captured.dialog.render(harness.view, { data: undefined }),
    'dsh-pair-done',
  ));

  dialogTree = harness.captured.dialog.render(harness.view, { data: undefined });
  assert.equal(findByKey(dialogTree, 'dsh-pair-status-card'), undefined);
  const qrCard = findByKey(dialogTree, 'dsh-qr-card');
  assert.ok(qrCard);
  const autoClosedPill = findByKey(qrCard, 'dsh-pair-state-pill');
  assert.ok(autoClosedPill);
  assert.equal(autoClosedPill.type, 'pill');
  assert.equal(autoClosedPill.props.text, '防蹭已自动关闭');
  assert.equal(autoClosedPill.props.tone, 'success');
  assert.equal(findByKey(qrCard, 'dsh-pair-emergency-close'), undefined);
  const reopen = findByKey(qrCard, 'dsh-pair-start');
  assert.ok(reopen);
  assert.equal(reopen.props.text, '重新开启防蹭');
  assert.equal(reopen.props.variant, 'primary');
  const back = findByKey(qrCard, 'dsh-pair-done');
  assert.ok(back);
  assert.equal(back.props.text, '返回');
  assert.equal(back.props.variant, 'ghost');

  await back.props.onPress({ kind: 'press' });
  await taskMock.flush();
  assert.equal(closeRequests, 0, 'returning to the idle card must not close the gate');
  dialogTree = harness.captured.dialog.render(harness.view, { data: undefined });
  assert.equal(findByKey(dialogTree, 'dsh-qr-card'), undefined);
  const idleCard = findByKey(dialogTree, 'dsh-pair-status-card');
  assert.ok(idleCard);
  const idleStart = findByKey(dialogTree, 'dsh-pair-start');
  assert.ok(idleStart);
  assert.equal(idleStart.props.text, '开启防蹭扫码');
  harness.disposing.Fire('quit');
  await taskMock.flush();
});

test('auto remote enable is used when local info initially has no HTTPS tunnel', async () => {
  const harness = createInitHarness();
  harness.setLocalInfo({ pid: 7, urls: ['http://127.0.0.1:4096'] });
  harness.setPairCode({ code: 'PAIR-REMOTE', expiresIn: 60 });
  harness.setHttpHandler(makeLoginHttpHandler(harness, async (request, url) => {
    if (url.pathname === OPEN_TUNNEL_PATH && request.method === 'GET') {
      return jsonResponse({
        enabled: true,
        registration: { open: false },
        tunnels: [],
        activeBridges: 0,
      });
    }
    if (url.pathname === `${OPEN_TUNNEL_PATH}/registration` && request.method === 'POST') {
      return jsonResponse({ registration: { open: request.json.open, expiresAt: null, remaining: 1, remainingUses: 1, maxRegistrations: 1, durationMinutes: 2 } });
    }
    return null;
  }));
  const { taskMock } = loadInit(harness);
  await taskMock.flush();
  await loginViaSettings(harness, taskMock);

  let infoCalls = 0;
  harness.setLocalInfo(() => {
    infoCalls += 1;
    return {
      pid: 7,
      urls: [infoCalls === 1 ? 'http://127.0.0.1:4096' : 'https://tunnel.example'],
    };
  });
  const tree = harness.captured.dialog.render(harness.view, { data: undefined });
  const start = findByKey(tree, 'dsh-pair-start');
  assert.ok(start);
  await start.props.onPress({ kind: 'press' });
  await taskMock.flush();
  assert.equal(harness.appServiceCalls.getRemote, 1);
  assert.deepEqual(harness.appServiceCalls.setRemote, [true]);
  assert.equal(harness.appServiceCalls.start, 1);
  assert.equal(harness.serverCalls.pair, 1);
  const qrText = textOf(harness.captured.dialog.render(harness.view, { data: undefined }));
  assert.ok(qrText.includes('二维码有效期：'));
  harness.disposing.Fire('quit');
  await taskMock.flush();
});

test('failed gate close remains retryable from emergency button, dialog dismiss and plugin dispose', async () => {
  const harness = createInitHarness();
  let gateOpen = false;
  let closeAttempts = 0;
  const failCount = 2;
  harness.setHttpHandler(makeLoginHttpHandler(harness, async (request, url) => {
    if (url.pathname === OPEN_TUNNEL_PATH && request.method === 'GET') {
      return jsonResponse({
        enabled: true,
        registration: { open: gateOpen },
        tunnels: [],
        activeBridges: 0,
      });
    }
    if (url.pathname === `${OPEN_TUNNEL_PATH}/registration` && request.method === 'POST') {
      if (request.json.open === true) {
        gateOpen = true;
        return jsonResponse({ registration: { open: true, expiresAt: harness.now() + 120000 } });
      }
      closeAttempts += 1;
      if (closeAttempts <= failCount) {
        return jsonResponse({ error: { code: 'INTERNAL', message: 'close failed' } }, 500);
      }
      gateOpen = false;
      return jsonResponse({ registration: { open: false } });
    }
    return null;
  }));
  const { taskMock } = loadInit(harness);
  await taskMock.flush();
  await loginViaSettings(harness, taskMock);

  let dialogTree = harness.captured.dialog.render(harness.view, { data: undefined });
  assert.equal(
    findByKey(dialogTree, 'dsh-pair-emergency-close'),
    undefined,
    'idle state must not render the emergency close button',
  );
  const startButton = findByKey(dialogTree, 'dsh-pair-start');
  assert.ok(startButton);
  await startButton.props.onPress({ kind: 'press' });
  await taskMock.flush();
  assert.equal(gateOpen, true);

  dialogTree = harness.captured.dialog.render(harness.view, { data: undefined });
  assert.equal(
    findByKey(dialogTree, 'dsh-pair-status-card'),
    undefined,
    'QR ready state must hide the startup status card',
  );
  let emergency = findByKey(dialogTree, 'dsh-pair-emergency-close');
  assert.ok(emergency);
  assert.equal(emergency.props.disabled, false);
  assert.equal(emergency.props.variant, 'outline');
  await emergency.props.onPress({ kind: 'press' });
  await taskMock.flush();
  assert.equal(closeAttempts, 1);
  assert.ok(harness.toasts.error.some(([title]) => title === '关闭防蹭失败'));

  dialogTree = harness.captured.dialog.render(harness.view, { data: undefined });
  assert.equal(findByKey(dialogTree, 'dsh-qr-card'), undefined);
  assert.ok(findByKey(dialogTree, 'dsh-pair-status-card'));
  emergency = findByKey(dialogTree, 'dsh-pair-emergency-close');
  assert.ok(emergency);
  assert.equal(emergency.props.disabled, false, 'emergency close must stay enabled after a failed close');
  assert.equal(emergency.props.variant, 'danger');
  const pendingPill = findByKey(dialogTree, 'dsh-pair-state-pill');
  assert.ok(pendingPill);
  assert.equal(pendingPill.props.text, '等待关闭防蹭');
  assert.equal(pendingPill.props.tone, 'warning');

  harness.captured.dialog.onDismiss();
  await waitUntil(() => closeAttempts >= 2);
  assert.equal(closeAttempts, 2);
  assert.equal(gateOpen, true);

  harness.disposing.Fire('quit');
  await waitUntil(() => closeAttempts >= 3);
  assert.equal(closeAttempts, 3);
  assert.equal(gateOpen, false);
  await waitUntil(() => {
    const tree = harness.captured.dialog.render(harness.view, { data: undefined });
    const button = findByKey(tree, 'dsh-pair-emergency-close');
    return !button || button.props.disabled === true;
  });
  const finalTree = harness.captured.dialog.render(harness.view, { data: undefined });
  assert.equal(findByKey(finalTree, 'dsh-pair-emergency-close'), undefined);
  const finalPill = findByKey(finalTree, 'dsh-pair-state-pill');
  assert.ok(finalPill);
  assert.equal(finalPill.props.text, '防蹭已锁定');
});
