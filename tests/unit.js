#!/usr/bin/env node
// Unit tests for src/lib.js with a mocked CopyQ scripting API.
// Run: node tests/unit.js
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const LIB = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib.js'), 'utf8');

// CopyQ returns colours as lowercase #rrggbb.
function normColor(c) { return String(c).toLowerCase(); }

// Minimal ByteArray stand-in: a Buffer.
function makeEnv(opts) {
  opts = opts || {};
  const store = Object.assign({}, opts.settings || {});
  const env = {
    calls: { popup: [], copy: [], setData: {}, execute: [], requests: [], change: [], log: [], action: [] },
    icon: Object.assign({ color: '', tag: '', tagColor: '#000000' }, opts.icon || {}),
    clipboardData: opts.clipboard || {},
    itemData: opts.item || {},
    items: opts.items || [],
  };
  const g = {
    str: (v) => (Buffer.isBuffer(v) ? v.toString('utf8') : String(v)),
    toBase64: (v) => Buffer.from(v).toString('base64'),
    md5sum: (v) => require('crypto').createHash('md5').update(Buffer.from(v)).digest('hex'),
    settings: (k, v) => {
      if (arguments.length === 0) return Object.keys(store);
      if (v === undefined) return store[k];
      store[k] = typeof v === 'boolean' ? String(v) : v;   // CopyQ returns strings
    },
    serverLog: (m) => env.calls.log.push(m),
    popup: (t, m) => env.calls.popup.push([t, m]),
    sleep: () => {},
    dataFormats: () => Object.keys(env.itemData),
    data: (m) => env.itemData[m],
    setData: (m, v) => { env.calls.setData[m] = v; return true; },
    clipboard: (m) => {
      if (m === '?') return Object.keys(env.clipboardData).join('\n');
      return env.clipboardData[m];
    },
    copy: (item) => env.calls.copy.push(item),
    selectedItems: () => opts.selected || [],
    selectedTab: () => '&clipboard',
    tab: () => {},
    getItem: (row) => Object.assign({}, env.items[row]),
    change: (row, m, v) => { env.items[row][m] = v; env.calls.change.push([row, m]); },
    dialog: function () { env.calls.dialogArgs = Array.from(arguments); return opts.dialogResult; },
    execute: function () {
      const args = Array.from(arguments);
      env.calls.execute.push(args);
      return opts.execute ? opts.execute(args) : undefined;
    },
    TemporaryFile: function () {
      this.openWriteOnly = () => true;
      this.write = (d) => { env.lastTempWrite = d; };
      this.close = () => {};
      this.fileName = () => opts.tempName || '/tmp/copyq.abc';
      this.remove = () => true;
    },
    Dir: function (p) {
      this.tempPath = () => '/tmp';
      this.mkdir = (n) => { if (env.locked) return false; env.locked = true; return true; };
      this.rmdir = () => { env.locked = false; return true; };
    },
    iconColor: (v) => { if (v === undefined) return env.icon.color; env.icon.color = v ? normColor(v) : ''; },
    iconTag: (v) => { if (v === undefined) return env.icon.tag; env.icon.tag = v; },
    iconTagColor: (v) => { if (v === undefined) return env.icon.tagColor; env.icon.tagColor = v ? normColor(v) : '#000000'; },
    action: (cmd, sep) => env.calls.action.push(cmd),
    Date: Date, JSON: JSON, Object: Object, Array: Array, String: String, Number: Number,
    parseInt: parseInt, isNaN: isNaN, Error: Error, Buffer: Buffer,
  };
  if (opts.noIconApi) { delete g.iconColor; delete g.iconTag; delete g.iconTagColor; }
  if (opts.network) {
    g.NetworkRequest = function () {
      this.headers = {};
      this.request = (method, url, body) => {
        env.calls.requests.push({ method, url, body, headers: this.headers });
        return opts.network({ method, url, body, headers: this.headers });
      };
    };
  }
  g.global = g;
  g.clipboardFormatsToSave = () => ['text/plain'];
  vm.createContext(g);
  vm.runInContext(LIB, g);
  env.g = g;
  env.store = store;
  return env;
}

function okReply(content) {
  return { status: 200, data: Buffer.from(JSON.stringify({ choices: [{ message: { content } }] })) };
}

const PNG = Buffer.from('89504e470d0a1a0a-fake-png');
const tests = [];
function test(name, fn) { tests.push([name, fn]); }

// ---------- pure helpers ----------

test('chatUrl normalises endpoints', () => {
  const { g } = makeEnv();
  assert.strictEqual(g.altText.chatUrl('https://api.openai.com/v1'), 'https://api.openai.com/v1/chat/completions');
  assert.strictEqual(g.altText.chatUrl(' https://x/v1/// '), 'https://x/v1/chat/completions');
  assert.strictEqual(g.altText.chatUrl('http://h:1/v1/chat/completions'), 'http://h:1/v1/chat/completions');
  assert.throws(() => g.altText.chatUrl(''), /No endpoint/);
  assert.throws(() => g.altText.chatUrl('ftp://x'), /http/);
});

test('parseResponse: string, array parts, cleaning, errors', () => {
  const { g } = makeEnv();
  const p = g.altText.parseResponse;
  assert.strictEqual(p(200, JSON.stringify({ choices: [{ message: { content: ' "A cat." ' } }] })), 'A cat.');
  assert.strictEqual(p(200, JSON.stringify({ choices: [{ message: { content: 'Alt-text: A dog.' } }] })), 'A dog.');
  assert.strictEqual(p(200, JSON.stringify({ choices: [{ message: { content: [{ type: 'text', text: 'Part ' }, { type: 'text', text: 'two' }] } }] })), 'Part two');
  assert.strictEqual(p(200, JSON.stringify({ choices: [{ message: { content: 'He said "hi" to "me"' } }] })), 'He said "hi" to "me"');
  assert.throws(() => p(401, JSON.stringify({ error: { message: 'Invalid API key' } })), /HTTP 401: Invalid API key/);
  assert.throws(() => p(500, 'oops'), /HTTP 500: oops/);
  assert.throws(() => p(200, 'not json'), /invalid JSON/);
  assert.throws(() => p(200, JSON.stringify({ choices: [{ message: { content: '' } }] })), /no alt-text/);
  assert.throws(() => p(200, JSON.stringify({ error: { message: 'bad model' } })), /bad model/);
});

test('buildRequestBody: OpenAI vision format with prompt, model, max_tokens', () => {
  const { g } = makeEnv();
  const body = JSON.parse(g.altText.buildRequestBody({ model: 'm', prompt: 'P', maxTokens: 50 }, 'image/png', 'QUJD'));
  assert.deepStrictEqual(body, {
    model: 'm', max_tokens: 50,
    messages: [{ role: 'user', content: [
      { type: 'text', text: 'P' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } }] }],
  });
});

test('loadConfig defaults and string-typed settings', () => {
  const { g } = makeEnv({ settings: { 'altText/enabled': 'false', 'altText/timeout': '15', 'altText/maxTokens': 'x' } });
  const c = g.altText.loadConfig();
  assert.strictEqual(c.enabled, false);
  assert.strictEqual(c.timeout, 15);
  assert.strictEqual(c.maxTokens, 300);
  assert.strictEqual(c.endpoint, 'https://api.openai.com/v1');
  assert.strictEqual(c.token, '');
});

test('clipboardFormatsToSave includes image formats', () => {
  const { g } = makeEnv();
  const f = g.clipboardFormatsToSave();
  assert.ok(f.includes('text/plain') && f.includes('image/png') && f.includes('image/jpeg'));
});

// ---------- automatic command ----------

function autoEnv(extra) {
  return makeEnv(Object.assign({
    settings: { 'altText/endpoint': 'https://llm.example/v1', 'altText/token': 'tok', 'altText/model': 'vm', 'altText/notify': 'false' },
    item: { 'image/png': PNG },
    clipboard: { 'image/png': Buffer.from('reencoded') },
    network: () => okReply('A chart.'),
  }, extra || {}));
}

test('onClipboard via NetworkRequest: headers, item formats, clipboard', () => {
  const env = autoEnv();
  env.g.altText.onClipboard();
  const req = env.calls.requests[0];
  assert.strictEqual(env.calls.requests.length, 1);
  assert.strictEqual(req.method, 'POST');
  assert.strictEqual(req.url, 'https://llm.example/v1/chat/completions');
  assert.strictEqual(req.headers.Authorization, 'Bearer tok');
  assert.strictEqual(req.headers['Content-Type'], 'application/json');
  const body = JSON.parse(req.body);
  assert.strictEqual(body.messages[0].content[1].image_url.url, 'data:image/png;base64,' + PNG.toString('base64'));

  const sd = env.calls.setData;
  assert.strictEqual(sd['text/plain'], 'A chart.');
  assert.strictEqual(sd['application/x-alt-text'], 'A chart.');
  const bundle = JSON.parse(sd['application/x-image-alttext+json']);
  assert.strictEqual(bundle.alt, 'A chart.');
  assert.strictEqual(bundle.mime, 'image/png');
  assert.strictEqual(Buffer.from(bundle.image, 'base64').toString(), PNG.toString());
  assert.strictEqual(bundle.model, 'vm');

  assert.strictEqual(env.calls.copy.length, 1);
  const clip = env.calls.copy[0];
  assert.deepStrictEqual(Object.keys(clip).sort(),
    ['application/x-alt-text', 'application/x-image-alttext+json', 'image/png', 'text/plain']);
  assert.strictEqual(clip['image/png'], PNG);
  assert.strictEqual(env.locked, false, 'lock released');
});

test('onClipboard: no Authorization header when token is empty', () => {
  const env = autoEnv();
  env.store['altText/token'] = '';
  env.g.altText.onClipboard();
  assert.strictEqual(env.calls.requests[0].headers.Authorization, undefined);
});

test('onClipboard: prefers png over jpeg, uses jpeg if only one', () => {
  let env = autoEnv({ item: { 'image/jpeg': Buffer.from('J'), 'image/png': PNG } });
  env.g.altText.onClipboard();
  assert.ok(JSON.parse(env.calls.requests[0].body).messages[0].content[1].image_url.url.startsWith('data:image/png'));
  env = autoEnv({ item: { 'image/jpeg': Buffer.from('J') } });
  env.g.altText.onClipboard();
  assert.ok(JSON.parse(env.calls.requests[0].body).messages[0].content[1].image_url.url.startsWith('data:image/jpeg'));
});

test('onClipboard skips: disabled, no image, has text, already processed, CopyQ-owned', () => {
  const cases = [
    [{ settings: { 'altText/enabled': 'false' } }, 'disabled'],
    [{ item: { 'text/plain': Buffer.from('hi') } }, 'text only'],
    [{ item: { 'image/png': PNG, 'text/plain': Buffer.from('A1\tB1') } }, 'image with text'],
    [{ item: { 'image/png': PNG, 'application/x-image-alttext+json': '{}' } }, 'already processed'],
    [{ item: { 'image/png': PNG, 'application/x-copyq-owner': 'x' } }, 'owned'],
    [{ item: { 'image/bmp': PNG } }, 'unsupported format'],
  ];
  for (const [o, name] of cases) {
    const env = autoEnv(o);
    env.g.altText.onClipboard();
    assert.strictEqual(env.calls.requests.length, 0, name);
    assert.deepStrictEqual(env.calls.setData, {}, name);
  }
  // image + whitespace-only text is still processed
  const env = autoEnv({ item: { 'image/png': PNG, 'text/plain': Buffer.from('  ') } });
  env.g.altText.onClipboard();
  assert.strictEqual(env.calls.requests.length, 1);
});

test('onClipboard: clipboard changed while waiting -> history updated, clipboard not replaced', () => {
  const env = autoEnv({
    network: () => { env.clipboardData = { 'text/plain': Buffer.from('something else') }; return okReply('X'); },
  });
  env.g.altText.onClipboard();
  assert.strictEqual(env.calls.setData['text/plain'], 'X');
  assert.strictEqual(env.calls.copy.length, 0);
});

test('onClipboard: endpoint error -> no formats, error logged, lock released', () => {
  const env = autoEnv({ network: () => ({ status: 401, data: Buffer.from('{"error":{"message":"bad key"}}') }) });
  env.store['altText/notify'] = 'true';
  env.g.altText.onClipboard();
  assert.deepStrictEqual(env.calls.setData, {});
  assert.strictEqual(env.calls.copy.length, 0);
  assert.ok(env.calls.log[0].includes('HTTP 401: bad key'));
  assert.strictEqual(env.calls.popup[0][0], 'Alt-text failed');
  assert.strictEqual(env.locked, false);
});

test('onClipboard: duplicate run reuses previous result instead of a second request', () => {
  const env = autoEnv();
  env.g.altText.onClipboard();
  assert.strictEqual(env.calls.requests.length, 1);
  // Simulate a second run for the same clipboard change that had to wait for the lock.
  env.calls.setData = {};
  env.clipboardData = { 'image/png': Buffer.from('reencoded') };  // as before the first copy()
  let first = true;
  env.g.Dir = function () {
    this.tempPath = () => '/tmp';
    this.mkdir = () => { if (first) { first = false; return false; } return true; };
    this.rmdir = () => true;
  };
  env.g.altText.onClipboard();
  assert.strictEqual(env.calls.requests.length, 1, 'no second request');
  assert.strictEqual(env.calls.setData['text/plain'], 'A chart.');
  // The first run did not replace the clipboard (here: it still holds the
  // plain image), so the waiting run does it.
  assert.strictEqual(env.calls.copy.length, 2);
  assert.strictEqual(env.calls.copy[1]['text/plain'], 'A chart.');

  // If the first run did replace it (clipboard now has our formats), don't copy again.
  // Simulate: our fingerprint is taken, then while we wait the first run
  // replaces the clipboard.
  env.clipboardData = { 'image/png': Buffer.from('reencoded') };
  first = true;
  env.g.Dir = function () {
    this.tempPath = () => '/tmp';
    this.mkdir = () => {
      if (first) {
        first = false;
        env.clipboardData = { 'image/png': Buffer.from('reencoded'), 'application/x-image-alttext+json': '{}' };
        return false;
      }
      return true;
    };
    this.rmdir = () => true;
  };
  env.g.altText.onClipboard();
  assert.strictEqual(env.calls.requests.length, 1, 'still no second request');
  assert.strictEqual(env.calls.copy.length, 2, 'no extra copy');
});

test('onClipboard: stale lock is broken', () => {
  const env = autoEnv();
  env.locked = true;
  env.store['altText/state/lockTime'] = Date.now() - 10 * 60 * 1000;
  env.g.altText.onClipboard();
  assert.strictEqual(env.calls.requests.length, 1);
});


test('same content again: reuses result, no new request; new settings -> new request', () => {
  const env = autoEnv();
  env.g.altText.onClipboard();
  env.calls.setData = {};
  env.g.altText.onClipboard();                    // e.g. CopyQ fired again
  assert.strictEqual(env.calls.requests.length, 1);
  assert.strictEqual(env.calls.setData['text/plain'], 'A chart.');
  env.store['altText/prompt'] = 'Different prompt';
  env.g.altText.onClipboard();
  assert.strictEqual(env.calls.requests.length, 2, 'prompt change -> new request');
  env.store['altText/model'] = 'other-model';
  env.g.altText.onClipboard();
  assert.strictEqual(env.calls.requests.length, 3, 'model change -> new request');
});

test('failure: same content not retried for 30 s, then retried', () => {
  let n = 0;
  const env = autoEnv({ network: () => { n++; return { status: 503, data: Buffer.from('busy') }; } });
  env.g.altText.onClipboard();
  env.g.altText.onClipboard();
  env.g.altText.onClipboard();
  assert.strictEqual(n, 1, 'no retry storm');
  assert.strictEqual(env.calls.action.length, 1, 'error look scheduled once');
  env.store['altText/state/lastTime'] = Date.now() - 31000;
  env.g.altText.onClipboard();
  assert.strictEqual(n, 2, 'retried after the window');
  // A different image is tried right away.
  env.clipboardData = { 'image/png': Buffer.from('new image') };
  env.g.altText.onClipboard();
  assert.strictEqual(n, 3);
});

// ---------- curl fallback ----------

test('curl fallback: config on stdin, token not in argv, status parsed', () => {
  let stdin = null;
  const env = autoEnv({
    network: null,
    tempName: 'C:\\Users\\me\\AppData\\Local\\Temp\\copyq.x"y',
    execute: (args) => {
      stdin = args[args.indexOf(null) + 1];
      return { exit_code: 0, stdout: Buffer.from(JSON.stringify({ choices: [{ message: { content: 'Via curl' } }] }) + '\n__ALTTEXT_HTTP_STATUS__:200'), stderr: Buffer.from('') };
    },
  });
  env.g.altText.onClipboard();
  const args = env.calls.execute[0];
  assert.deepStrictEqual(args.slice(0, 4), ['curl', '--config', '-', null]);
  assert.ok(!args.slice(0, 3).join(' ').includes('tok'), 'token not on command line');
  assert.ok(stdin.includes('url = "https://llm.example/v1/chat/completions"'));
  assert.ok(stdin.includes('header = "Authorization: Bearer tok"'));
  assert.ok(stdin.includes('data-binary = "@C:\\\\Users\\\\me\\\\AppData\\\\Local\\\\Temp\\\\copyq.x\\"y"'), stdin);
  assert.ok(stdin.includes('max-time = 60'));
  assert.ok(JSON.parse(env.lastTempWrite).model === 'vm');
  assert.strictEqual(env.calls.setData['text/plain'], 'Via curl');
});

test('curl fallback: HTTP error and curl failure', () => {
  let env = autoEnv({
    network: null,
    execute: () => ({ exit_code: 0, stdout: Buffer.from('{"error":{"message":"nope"}}\n__ALTTEXT_HTTP_STATUS__:403'), stderr: Buffer.from('') }),
  });
  env.g.altText.onClipboard();
  assert.ok(env.calls.log[0].includes('HTTP 403: nope'), env.calls.log[0]);

  env = autoEnv({
    network: null,
    execute: () => ({ exit_code: 7, stdout: Buffer.from(''), stderr: Buffer.from('curl: (7) Failed to connect') }),
  });
  env.g.altText.onClipboard();
  assert.ok(env.calls.log[0].includes('curl exit 7') && env.calls.log[0].includes('Failed to connect'));

  env = autoEnv({ network: null, execute: () => { throw new Error('not found'); } });
  env.g.altText.onClipboard();
  assert.ok(env.calls.log[0].includes('Could not run curl'));
});

// ---------- menu command ----------

test('generateForSelection updates selected image items in place and copies', () => {
  const env = autoEnv({
    items: [{ 'image/png': PNG }, { 'text/plain': Buffer.from('t') }],
    selected: [0, 1],
  });
  env.g.altText.generateForSelection();
  assert.strictEqual(env.calls.requests.length, 1);
  assert.strictEqual(env.items[0]['text/plain'], 'A chart.');
  assert.ok(env.items[0]['application/x-image-alttext+json']);
  assert.strictEqual(env.items.length, 2);
  assert.strictEqual(env.calls.copy[0]['text/plain'], 'A chart.');
});


// ---------- icon status ----------

test('icon: busy look during request, user look restored after', () => {
  let during = null;
  const env = autoEnv({
    icon: { color: '#00ff00', tag: 'X', tagColor: '#123456' },
    network: () => { during = Object.assign({}, env.icon); return okReply('Done.'); },
  });
  env.g.altText.onClipboard();
  assert.deepStrictEqual(during, { color: '#ff8c00', tag: '\u2026', tagColor: '#000000' });
  assert.deepStrictEqual(env.icon, { color: '#00ff00', tag: 'X', tagColor: '#123456' });
  assert.strictEqual(env.calls.action.length, 0);
});

test('icon: error look, delayed restore scheduled; restore only undoes the error look', () => {
  const env = autoEnv({ network: () => ({ status: 500, data: Buffer.from('boom') }) });
  env.g.altText.onClipboard();
  assert.strictEqual(env.icon.color, '#d00000');
  assert.strictEqual(env.icon.tag, '!');
  assert.strictEqual(env.calls.action.length, 1);
  assert.ok(/sleep\(5000\).*altText\.restoreIconAfterError\(\)/.test(env.calls.action[0]), env.calls.action[0]);
  env.g.altText.restoreIconAfterError();
  assert.deepStrictEqual([env.icon.color, env.icon.tag], ['', '']);

  // A new request started before the delayed restore: leave its busy look.
  env.g.iconColor('#ff8c00'); env.g.iconTag('\u2026');
  env.g.altText.restoreIconAfterError();
  assert.strictEqual(env.icon.tag, '\u2026');
});

test('icon: request starting during the error look restores the user look, not red', () => {
  const env = autoEnv({ icon: { color: '#0000ff', tag: '', tagColor: '#000000' },
    network: () => ({ status: 500, data: Buffer.from('boom') }) });
  env.g.altText.onClipboard();                     // -> red, user look saved
  assert.strictEqual(env.icon.color, '#d00000');
  // Next request (same CopyQ state, a different image) succeeds before the
  // delayed restore ran.
  env.clipboardData = { 'image/png': Buffer.from('another image') };
  env.g.NetworkRequest = function () { this.headers = {}; this.request = () => okReply('Fine.'); };
  env.g.altText.onClipboard();
  assert.strictEqual(env.icon.color, '#0000ff');
  assert.strictEqual(env.icon.tag, '');
});

test('icon: skipped runs and duplicate runs do not touch the icon', () => {
  const env = autoEnv({ item: { 'text/plain': Buffer.from('hi') }, icon: { color: '#abcdef', tag: 'u', tagColor: '#000000' } });
  env.g.iconColor = (v) => { if (v !== undefined) throw new Error('icon changed'); return '#abcdef'; };
  env.g.altText.onClipboard();
});

test('icon: works without the icon API', () => {
  const env = autoEnv({ noIconApi: true });
  env.g.altText.onClipboard();
  assert.strictEqual(env.calls.setData['text/plain'], 'A chart.');
});

test('icon: menu command shows busy and error looks too', () => {
  let during = null;
  const env = autoEnv({
    items: [{ 'image/png': PNG }], selected: [0],
    network: () => { during = env.icon.tag; return { status: 401, data: Buffer.from('{}') }; },
  });
  env.g.altText.generateForSelection();
  assert.strictEqual(during, '\u2026');
  assert.strictEqual(env.icon.tag, '!');
  assert.strictEqual(env.calls.action.length, 1);
  assert.strictEqual(env.locked, false);
});

// ---------- settings dialog ----------

test('showSettings saves values from dialog', () => {
  const env = makeEnv({
    dialogResult: {
      'Generate alt-text automatically for copied images': false,
      'Endpoint URL': ' http://localhost:11434/v1 ',
      'Model': 'llava',
      'API token (optional)': '',
      'Max tokens': '120',
      'Timeout (seconds)': 'abc',
      'Show popups': true,
      'Prompt': 'Short alt text please.\n',
    },
  });
  assert.strictEqual(env.g.altText.showSettings(), true);
  assert.strictEqual(env.store['altText/enabled'], 'false');
  assert.strictEqual(env.store['altText/endpoint'], 'http://localhost:11434/v1');
  assert.strictEqual(env.store['altText/model'], 'llava');
  assert.strictEqual(env.store['altText/token'], '');
  assert.strictEqual(env.store['altText/maxTokens'], 120);
  assert.strictEqual(env.store['altText/timeout'], 60);
  assert.strictEqual(env.store['altText/prompt'], 'Short alt text please.');
  // Prompt default is multi-line so CopyQ shows a text area.
  const args = env.calls.dialogArgs;
  assert.ok(args[args.indexOf('Prompt') + 1].includes('\n'));
  // Checkbox defaults are booleans so CopyQ shows checkboxes.
  assert.strictEqual(typeof args[args.indexOf('Show popups') + 1], 'boolean');
});

test('showSettings: cancel keeps settings, bad URL rejected', () => {
  let env = makeEnv({ dialogResult: undefined, settings: { 'altText/model': 'keep' } });
  assert.strictEqual(env.g.altText.showSettings(), false);
  assert.strictEqual(env.store['altText/model'], 'keep');

  env = makeEnv({ dialogResult: { 'Endpoint URL': 'localhost:1234' } });
  assert.strictEqual(env.g.altText.showSettings(), false);
  assert.strictEqual(env.store['altText/endpoint'], undefined);
});

let failed = 0;
for (const [name, fn] of tests) {
  try { fn(); console.log('PASS ' + name); } catch (e) { failed++; console.log('FAIL ' + name + '\n  ' + (e.stack || e)); }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
