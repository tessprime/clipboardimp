#!/usr/bin/env node
// Builds dist/copyq-alt-text.ini, a CopyQ commands file that can be imported
// with "Commands > Load Commands..." (or `copyq importCommands`).
'use strict';
const fs = require('fs');
const path = require('path');

const root = __dirname;
const lib = fs.readFileSync(path.join(root, 'src', 'lib.js'), 'utf8');

const ICON_IMAGE = '\uf03e';   // FontAwesome "image"
const ICON_COG = '\uf013';     // FontAwesome "cog"
const ICON_MAGIC = '\uf0d0';   // FontAwesome "magic"

const commands = [
  {
    Name: 'Alt-text: library',
    IsScript: true,
    Icon: ICON_IMAGE,
    Command: lib,
  },
  {
    Name: 'Alt-text: generate for copied images',
    Automatic: true,
    Icon: ICON_IMAGE,
    Command: 'copyq:\naltText.onClipboard()',
  },
  {
    Name: 'Alt-text: generate for selected item',
    InMenu: true,
    Icon: ICON_MAGIC,
    Command: 'copyq:\naltText.generateForSelection()',
  },
  {
    Name: 'Alt-text: Settings',
    InMenu: true,
    Icon: ICON_COG,
    Command: 'copyq:\naltText.showSettings()',
  },
];

// QSettings-style escaping as written by CopyQ's exportCommands().
function escapeValue(s) {
  let out = '';
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\t') out += '\\t';
    else if (cp > 0x7e) out += '\\x' + cp.toString(16);
    else out += ch;
  }
  return out;
}

function formatValue(v) {
  if (v === true) return 'true';
  if (v === false) return 'false';
  const s = String(v);
  if (s.includes('\n')) {
    // Multi-line values: quoted, each line indented, as CopyQ exports them.
    return '"\n' + s.replace(/\r\n/g, '\n').replace(/\n+$/, '')
      .split('\n').map((l) => '    ' + escapeValue(l)).join('\n') + '"';
  }
  return escapeValue(s);
}

function render() {
  let out = '[Commands]\n';
  commands.forEach((cmd, i) => {
    Object.keys(cmd).sort().forEach((k) => {
      out += `${i + 1}\\${k}=${formatValue(cmd[k])}\n`;
    });
  });
  out += `size=${commands.length}\n`;
  return out;
}

// Writes the commands file and returns its path.
function build() {
  fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
  const dest = path.join(root, 'dist', 'copyq-alt-text.ini');
  fs.writeFileSync(dest, render());
  return dest;
}

module.exports = { build, commandNames: commands.map((c) => c.Name) };

if (require.main === module) {
  console.log('wrote ' + path.relative(process.cwd(), build()));
}
