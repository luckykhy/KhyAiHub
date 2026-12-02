'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const app = path.join(root, 'delivery/channel/mobile/khy-os-client-app');
const settings = fs.readFileSync(path.join(app, 'lib/ui/screens/settings_screen_new.dart'), 'utf8');
const chat = fs.readFileSync(path.join(app, 'lib/ui/screens/chat_screen_new.dart'), 'utf8');
const store = fs.readFileSync(path.join(app, 'lib/core/config/api_profiles.dart'), 'utf8');

test('settings exposes explicit apply and saved-profile actions', () => {
  assert.match(settings, /应用并使用/);
  assert.match(settings, /保存当前为方案/);
  assert.match(settings, /_switchApiProfile/);
  assert.match(settings, /当前生效：/);
});

test('chat can switch saved API profiles from the more sheet', () => {
  assert.match(chat, /_apiProfileSection/);
  assert.match(chat, /_applyApiProfile/);
  assert.match(chat, /ApiProfileStore\.instance\.list\(\)/);
  assert.match(chat, /_loadConfig\(\)/);
});

test('API profiles stay in secure storage and preserve credentials', () => {
  assert.match(store, /FlutterSecureStorage/);
  assert.match(store, /api_profiles_v1/);
  assert.match(store, /api_key/);
  assert.match(store, /active_api_profile_v1/);
});
