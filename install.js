#!/usr/bin/env node
// Installs (or updates / uninstalls) the alt-text commands in a running CopyQ.
//
//   node install.js                 build, install or update, then set up the endpoint
//   node install.js --uninstall     remove the commands
//   node install.js --copyq PATH    use a specific copyq executable
//
// Endpoint setup is interactive in a terminal: it asks for the endpoint URL,
// API key (hidden) and model, tests them and saves them. Or pass:
//   --endpoint URL --model NAME --token KEY   (or set ALTTEXT_API_KEY)
//   --skip-test       save without the test request
//   --no-configure    leave the endpoint settings as they are
//
// The copyq executable is looked up in this order: --copyq, $COPYQ, PATH,
// then the default install locations on Windows and macOS.
// CopyQ must be running.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { build, commandNames } = require('./build.js');
const { configure } = require('./configure.js');

const NAME_PREFIX = 'Alt-text: ';

// Settings a user may have changed on our commands; kept across updates.
const PRESERVED = ['enable', 'shortcuts', 'globalShortcuts', 'isGlobalShortcut'];

function usage(code) {
  console.log(`Usage: node install.js [--copyq PATH] [--uninstall]
                       [--endpoint URL] [--model NAME] [--token KEY]
                       [--skip-test] [--no-configure] [--configure]

  --endpoint, --model, --token   endpoint settings (token also from $ALTTEXT_API_KEY)
  --configure      ask for the endpoint settings even if stdin is not a terminal
  --no-configure   don't touch the endpoint settings
  --skip-test      save the settings without sending a test image`);
  process.exit(code);
}

function parseArgs(argv) {
  const opts = { uninstall: false, copyq: null, endpoint: null, model: null, token: null,
    configure: null, skipTest: false };
  const valued = { '--copyq': 'copyq', '--endpoint': 'endpoint', '--model': 'model', '--token': 'token' };
  for (let i = 0; i < argv.length; ++i) {
    const a = argv[i];
    const eq = a.indexOf('=');
    const flag = eq > 0 ? a.slice(0, eq) : a;
    if (valued[flag]) {
      const v = eq > 0 ? a.slice(eq + 1) : argv[++i];
      if (v === undefined) { console.error(flag + ' needs a value'); usage(2); }
      opts[valued[flag]] = v;
    } else if (a === '--uninstall') opts.uninstall = true;
    else if (a === '--configure') opts.configure = true;
    else if (a === '--no-configure') opts.configure = false;
    else if (a === '--skip-test') opts.skipTest = true;
    else if (a === '-h' || a === '--help') usage(0);
    else { console.error('Unknown argument: ' + a); usage(2); }
  }
  if (opts.token === null && process.env.ALTTEXT_API_KEY !== undefined) opts.token = process.env.ALTTEXT_API_KEY;
  return opts;
}

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch (e) { return false; }
}

function findOnPath(names) {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const d of dirs) {
    for (const n of names) {
      const p = path.join(d, n);
      if (isFile(p)) return p;
    }
  }
  return null;
}

function findCopyq(explicit) {
  if (explicit) return explicit;
  if (process.env.COPYQ) return process.env.COPYQ;

  const win = process.platform === 'win32';
  const found = findOnPath(win ? ['copyq.exe', 'copyq.com'] : ['copyq']);
  if (found) return found;

  const candidates = [];
  if (win) {
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'],
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')]) {
      if (base) candidates.push(path.join(base, 'CopyQ', 'copyq.exe'));
    }
    if (process.env.USERPROFILE) {
      candidates.push(path.join(process.env.USERPROFILE, 'scoop', 'apps', 'copyq', 'current', 'copyq.exe'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/CopyQ.app/Contents/MacOS/CopyQ',
      path.join(os.homedir(), 'Applications', 'CopyQ.app', 'Contents', 'MacOS', 'CopyQ'));
  } else {
    candidates.push('/usr/bin/copyq', '/usr/local/bin/copyq', '/snap/bin/copyq',
      '/var/lib/flatpak/exports/bin/com.github.hluk.copyq',
      path.join(os.homedir(), '.local/share/flatpak/exports/bin/com.github.hluk.copyq'));
  }
  return candidates.find(isFile) || null;
}

function copyqEval(copyq, script) {
  const r = spawnSync(copyq, ['eval', '-'], { input: script, encoding: 'utf8', timeout: 60000 });
  if (r.error) throw new Error(`could not run ${copyq}: ${r.error.message}`);
  const out = (r.stdout || '').trim();
  const err = (r.stderr || '').trim();
  if (r.status !== 0) {
    if (/Cannot connect to server/i.test(err + out) && !/ScriptError/.test(err + out)) {
      throw new Error('cannot reach the CopyQ server; start CopyQ and try again.\n' + (err || out));
    }
    throw new Error(`copyq eval failed (exit ${r.status}):\n${err || out}`);
  }
  return out;
}

// Runs inside CopyQ. INI and the options are spliced in as JSON literals.
function installScript(ini, uninstall) {
  return `
var PREFIX = ${JSON.stringify(NAME_PREFIX)};
var PRESERVED = ${JSON.stringify(PRESERVED)};
var UNINSTALL = ${JSON.stringify(uninstall)};
var existing = commands();
var ours = {};
var kept = [];
var firstIndex = -1;
existing.forEach(function (c) {
    if (String(c.name).indexOf(PREFIX) === 0) {
        ours[c.name] = c;
        if (firstIndex === -1) firstIndex = kept.length;
    } else {
        kept.push(c);
    }
});
var removed = Object.keys(ours).length;
var incoming = UNINSTALL ? [] : importCommands(${JSON.stringify(ini)});
incoming.forEach(function (c) {
    var old = ours[c.name];
    if (!old) return;
    PRESERVED.forEach(function (k) { if (old[k] !== undefined) c[k] = old[k]; });
});
// Put our commands back where they were (or at the end on first install).
var at = firstIndex === -1 ? kept.length : firstIndex;
var result = kept.slice(0, at).concat(incoming, kept.slice(at));
setCommands(result);
print(JSON.stringify({ removed: removed, added: incoming.length, total: commands().length,
                       version: str(version()).split('\\n')[0] }));
`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  const copyq = findCopyq(opts.copyq);
  if (!copyq) {
    console.error('Could not find copyq. Pass --copyq PATH or set COPYQ.');
    process.exit(1);
  }

  let ini = '';
  if (!opts.uninstall) {
    const dest = build();
    ini = fs.readFileSync(dest, 'utf8');
    console.log('Built ' + path.relative(process.cwd(), dest));
  }

  let res;
  try {
    res = JSON.parse(copyqEval(copyq, installScript(ini, opts.uninstall)));
  } catch (e) {
    console.error('Error: ' + e.message);
    process.exit(1);
  }

  console.log(`Using ${copyq} (${res.version})`);
  if (opts.uninstall) {
    console.log(res.removed ? `Removed ${res.removed} alt-text command(s).` : 'No alt-text commands were installed.');
    console.log('Settings in the [altText] section of copyq-scripts.ini were left in place.');
    return;
  }
  if (res.added !== commandNames.length) {
    console.error(`Error: expected to add ${commandNames.length} commands, CopyQ imported ${res.added}.`);
    process.exit(1);
  }
  console.log(res.removed
    ? `Updated ${res.added} alt-text commands (kept your enable/shortcut changes).`
    : `Installed ${res.added} alt-text commands.`);

  const hasFlags = opts.endpoint !== null || opts.model !== null || opts.token !== null;
  const interactive = opts.configure === true || (opts.configure === null && !!process.stdin.isTTY);
  if (opts.configure === false) {
    console.log('Endpoint settings left unchanged (--no-configure).');
  } else if (interactive || hasFlags) {
    try {
      await configure((script) => copyqEval(copyq, script), {
        endpoint: opts.endpoint, model: opts.model, token: opts.token,
        interactive, skipTest: opts.skipTest,
      });
    } catch (e) {
      console.error('Error: ' + e.message);
      process.exit(1);
    }
  } else {
    console.log('Not a terminal: endpoint settings left unchanged. Pass --endpoint/--model/--token,');
    console.log('or use "Alt-text: Settings" in CopyQ.');
  }

  if (!res.removed) {
    console.log('\nIf copied images are not picked up, restart CopyQ once.');
  }
}

main().catch((e) => { console.error('Error: ' + (e.stack || e)); process.exit(1); });
