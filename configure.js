// Endpoint setup used by install.js: asks for (or takes from flags) the
// endpoint URL, API key and model, checks them with a real request through
// CopyQ, and saves them to CopyQ's [altText] settings.
'use strict';
const readline = require('readline');
const zlib = require('zlib');

// ---------- a small test image ----------

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

// A red circle on a white background: easy for any vision model to describe.
function testPng(size = 96) {
  const raw = Buffer.alloc((size * 3 + 1) * size);
  const r = size * 0.35, cx = size / 2, cy = size / 2;
  for (let y = 0; y < size; y++) {
    const row = y * (size * 3 + 1);
    raw[row] = 0;  // filter: none
    for (let x = 0; x < size; x++) {
      const inside = (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
      const o = row + 1 + x * 3;
      raw[o] = 255; raw[o + 1] = inside ? 0 : 255; raw[o + 2] = inside ? 0 : 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;  // 8-bit RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------- terminal input ----------

// Reads answers line by line; works with a terminal and with piped stdin.
function makeAsker() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
  const queue = [];
  const waiting = [];
  let closed = false;
  let muted = false;
  rl.on('line', (l) => (waiting.length ? waiting.shift()(l) : queue.push(l)));
  rl.on('close', () => { closed = true; while (waiting.length) waiting.shift()(null); });
  const origWrite = rl._writeToOutput;
  rl._writeToOutput = function (s) {
    if (muted && s !== '\r\n' && s !== '\n') return;  // hide typed secret
    origWrite.call(rl, s);
  };
  function nextLine() {
    if (queue.length) return Promise.resolve(queue.shift());
    if (closed) return Promise.resolve(null);
    return new Promise((res) => waiting.push(res));
  }
  return {
    async ask(question, { secret = false } = {}) {
      process.stdout.write(question);
      if (!process.stdin.isTTY) {
        const l = await nextLine();
        process.stdout.write('\n');
        return l;
      }
      muted = secret;
      const l = await nextLine();
      muted = false;
      return l;
    },
    close() { rl.close(); },
  };
}

// ---------- helpers ----------

function chatBase(endpoint) {
  return endpoint.trim().replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
}

function maskToken(t) {
  if (!t) return 'none';
  return t.length <= 8 ? '****' : t.slice(0, 3) + '…' + t.slice(-4);
}

async function listModels(endpoint, token) {
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const res = await fetch(chatBase(endpoint) + '/models', { headers, signal: AbortSignal.timeout(15000) });
  const text = await res.text();
  if (!res.ok) {
    let msg = text.slice(0, 200);
    try { const j = JSON.parse(text); if (j.error) msg = j.error.message || JSON.stringify(j.error); } catch (e) { /* keep text */ }
    const err = new Error(`HTTP ${res.status}: ${msg}`);
    err.status = res.status;
    throw err;
  }
  const json = JSON.parse(text);
  const list = Array.isArray(json) ? json : json.data || json.models || [];
  return list.map((m) => (typeof m === 'string' ? m : m.id || m.name)).filter(Boolean).sort();
}

// Asks CopyQ (the same code path the plugin uses) to describe the test image.
function testThroughCopyq(copyqEval, cfg) {
  const script = `
var cfg = altText.loadConfig();
var over = ${JSON.stringify(cfg)};
Object.keys(over).forEach(function (k) { cfg[k] = over[k]; });
print(altText.describe('image/png', fromBase64(${JSON.stringify(testPng().toString('base64'))}), cfg));`;
  return copyqEval(script);
}

function looksLikeUrl(s) { return /^https?:\/\/[^\s/]+/i.test(s); }

// ---------- main entry ----------

// opts: { endpoint, model, token, interactive, skipTest }
// Returns true if settings were saved.
async function configure(copyqEval, opts) {
  const current = JSON.parse(copyqEval('print(JSON.stringify(altText.loadConfig()))'));
  const interactive = opts.interactive;
  const asker = interactive ? makeAsker() : null;
  const ask = async (q, o) => {
    const a = await asker.ask(q, o);
    if (a === null) throw new Error('input ended before setup was finished');
    return a.trim();
  };

  try {
    console.log('\nEndpoint setup (any OpenAI-compatible server with a vision model).');
    if (interactive) console.log('Press Enter to keep the value in [brackets].');

    // Endpoint
    let endpoint = opts.endpoint;
    while (!endpoint) {
      if (!interactive) { endpoint = current.endpoint; break; }
      const a = await ask(`Endpoint URL [${current.endpoint}]: `);
      const v = a || current.endpoint;
      if (looksLikeUrl(v)) endpoint = v;
      else console.log('  Please enter a URL starting with http:// or https://, e.g. http://myhost:11434/v1');
    }
    endpoint = endpoint.trim();
    if (!looksLikeUrl(endpoint)) throw new Error('endpoint must start with http:// or https://: ' + endpoint);

    // Token
    let token = opts.token;
    if (token === undefined || token === null) {
      if (interactive) {
        const keep = current.token ? `keep ${maskToken(current.token)}, "-" to clear` : 'none';
        const a = await ask(`API key (optional, hidden) [${keep}]: `, { secret: true });
        token = a === '' ? current.token : a === '-' ? '' : a;
      } else {
        token = current.token;
      }
    }

    // Model: offer what the server lists.
    let model = opts.model;
    let models = null;
    try {
      models = await listModels(endpoint, token);
    } catch (e) {
      console.log(`  Could not list models (${e.message}).`);
      if (e.status === 401 || e.status === 403) console.log('  The API key looks wrong or missing.');
    }
    if (!model) {
      const dflt = models && models.length && !models.includes(current.model) ? models[0] : current.model;
      if (interactive) {
        if (models && models.length) {
          console.log('  Models on this server:');
          models.forEach((m, i) => console.log(`   ${String(i + 1).padStart(3)}. ${m}`));
          console.log('  (Pick one that accepts images.)');
        }
        const a = await ask(`Model (name${models && models.length ? ' or number' : ''}) [${dflt}]: `);
        const n = parseInt(a, 10);
        model = !a ? dflt : models && String(n) === a && n >= 1 && n <= models.length ? models[n - 1] : a;
      } else {
        model = current.model;
      }
    } else if (models && models.length && !models.includes(model)) {
      console.log(`  Note: "${model}" is not in the server's model list.`);
    }

    const cfg = { endpoint, model, token };
    console.log(`\nTesting ${chatBase(endpoint)} with model ${model}, key ${maskToken(token)}…`);
    let ok = false;
    if (opts.skipTest) {
      console.log('  Skipped (--skip-test).');
      ok = true;
    } else try {
      const alt = testThroughCopyq(copyqEval, cfg);
      console.log(`  OK. The test image (a red circle) was described as:\n  "${alt}"`);
      ok = true;
    } catch (e) {
      console.log('  Test failed: ' + e.message.replace(/\s+/g, ' ').replace(/--- backtrace ---.*/, '')
        .replace(/^copyq eval failed \(exit \d+\):\s*/, '').replace(/^ScriptError:\s*/, '').trim());
    }

    if (!ok) {
      if (!interactive) throw new Error('endpoint test failed; settings not saved (use --skip-test to save anyway)');
      const a = (await ask('Save these settings anyway? [y/N]: ')).toLowerCase();
      if (a !== 'y' && a !== 'yes') { console.log('Settings not changed.'); return false; }
    }

    copyqEval(`altText.saveConfig(${JSON.stringify(cfg)}); print('ok')`);
    console.log('Saved endpoint settings to CopyQ. (Prompt and other options: "Alt-text: Settings" in CopyQ.)');
    return true;
  } finally {
    if (asker) asker.close();
  }
}

module.exports = { configure, testPng, listModels, maskToken };
