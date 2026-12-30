'use strict';

const { MANIFEST_EXPORT_KEY } = require('../commandManifest');
const { execSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const EXTS = ['.json', '.yaml', '.yml', '.toml'];
const EXE = path.join(__dirname, '..', '..', '..', '..', 'desktop', 'dist', 'win-unpacked', 'KhyOS Desktop.exe');
const ICO = path.join(__dirname, '..', '..', '..', '..', 'core', 'works', 'brand', 'icon', 'khy-os.ico');

function reg(cmd) {
  try { execSync(cmd, { stdio: 'ignore' }); return true; } catch { return false; }
}

async function handleFileAssoc(parsed) {
  if (!fs.existsSync(EXE)) {
    console.log('KhyOS Desktop.exe not found. Run "npm run electron:build" in desktop/ first.');
    return;
  }
  for (const ext of EXTS) {
    reg(`reg add "HKCU\\Software\\Classes\\${ext}\\OpenWithProgids" /v KhyJsonFile /t REG_NONE /d "" /f`);
    reg(`reg add "HKCU\\Software\\Classes\\${ext}\\DefaultIcon" /ve /d "${ICO}" /f`);
    reg(`reg add "HKCU\\Software\\Classes\\KhyJsonFile\\shell\\open\\command" /ve /d "\\"${EXE}\\" \\"%1\\"" /f`);
    reg(`reg add "HKCU\\Software\\Classes\\KhyJsonFile\\DefaultIcon" /ve /d "${ICO}" /f`);
    console.log(`Registered ${ext} -> KhyOS Desktop`);
  }
  console.log('Done. Restart Explorer to refresh icons: taskkill /f /im explorer.exe && start explorer.exe');
}

module.exports = {
  [MANIFEST_EXPORT_KEY]: {
    name: 'file-assoc',
    aliases: ['assoc', 'fileassoc', '文件关联'],
    description: 'Register KhyOS Desktop as default handler for json/yaml/yml/toml',
    usage: 'file-assoc',
    category: 'system',
    handler: handleFileAssoc,
  },
};