/**
 * Unit tests for Capture Tools configuration and extension release alignment.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..');

function loadWebConfig() {
  const source = fs.readFileSync(path.join(ROOT, 'web', 'config.js'), 'utf8');
  const context = {};
  vm.runInNewContext(`${source}\nthis.CONFIG = CONFIG;`, context);
  return context.CONFIG;
}

describe('Capture Tools configuration (web/config.js)', () => {
  const config = loadWebConfig();
  const chromeManifest = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8')
  );
  const firefoxManifest = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'extension-firefox', 'manifest.json'), 'utf8')
  );

  test('Chrome and Firefox manifests share the same version matching CONFIG.EXTENSION_VERSION', () => {
    expect(chromeManifest.version).toBe(firefoxManifest.version);
    expect(config.EXTENSION_VERSION).toBe(chromeManifest.version);
  });

  test('CHROME_EXTENSION_URL points to the matching GitHub Release zip asset', () => {
    expect(config.CHROME_EXTENSION_URL).toBe(
      `https://github.com/JordanTranchina/stash/releases/download/extension-v${config.EXTENSION_VERSION}/stash-chrome-extension-v${config.EXTENSION_VERSION}.zip`
    );
  });

  test('FIREFOX_EXTENSION_URL points to the matching GitHub Release zip asset', () => {
    expect(config.FIREFOX_EXTENSION_URL).toBe(
      `https://github.com/JordanTranchina/stash/releases/download/extension-v${config.EXTENSION_VERSION}/stash-firefox-extension-v${config.EXTENSION_VERSION}.zip`
    );
  });

  test('IOS_SHORTCUT_URL is configured to a valid iCloud Shortcut link', () => {
    expect(config.IOS_SHORTCUT_URL).toMatch(/^https:\/\/www\.icloud\.com\/shortcuts\/[a-f0-9]+$/);
  });
});

describe('Extension WEB_APP_URL configuration', () => {
  const chromeConfig = require(path.join(ROOT, 'extension', 'config.js'));
  const firefoxConfig = require(path.join(ROOT, 'extension-firefox', 'config.js'));

  test('both extensions point to the clean production domain without Safe Browsing warnings', () => {
    expect(chromeConfig.WEB_APP_URL).toBe('https://stash.jordantranchina.com');
    expect(firefoxConfig.WEB_APP_URL).toBe('https://stash.jordantranchina.com');
    expect(chromeConfig.WEB_APP_URL).not.toContain('stash-lemon-zeta.vercel.app');
  });
});
