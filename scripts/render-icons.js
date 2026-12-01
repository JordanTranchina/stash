#!/usr/bin/env node
// Renders web/icons/logo.svg (the single source of the Stash logo) into every
// PNG icon the web app and both extensions use. Run: node scripts/render-icons.js
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const root = path.join(__dirname, '..');
const svg = fs.readFileSync(path.join(root, 'web/icons/logo.svg'), 'utf8');
const targets = [
  ['web/icons/icon192.png', 192], ['web/icons/icon512.png', 512],
  ...['extension', 'extension-firefox'].flatMap((dir) =>
    [16, 32, 48, 128].map((s) => [`${dir}/icons/icon${s}.png`, s])),
];

(async () => {
  const browser = await chromium.launch(
    process.env.PW_CHROME_EXECUTABLE ? { executablePath: process.env.PW_CHROME_EXECUTABLE } : {});
  const page = await browser.newPage();
  for (const [out, size] of targets) {
    await page.setViewportSize({ width: size, height: size });
    await page.setContent(`<style>html,body{margin:0;background:transparent}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`);
    await page.screenshot({ path: path.join(root, out), omitBackground: true });
    console.log(`${out} (${size}px)`);
  }
  await browser.close();
})();
