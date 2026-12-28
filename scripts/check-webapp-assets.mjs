import console from 'node:console';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { Script } from 'node:vm';

const pages = readdirSync('frontend/webapp').filter(name => name.endsWith('.html'));
const assets = new Set();
for (const page of pages) {
  const html = readFileSync('frontend/webapp/' + page, 'utf8');
  for (const [, url] of html.matchAll(/(?:src|href)=["'](\/(?:webapp|shared)\/static\/[^"'?]+)/g)) {
    assets.add(url);
  }
}

assert(assets.size > 0, 'No Mini App assets found');
for (const url of assets) {
  const source = readFileSync('frontend' + url, 'utf8');
  assert(source.trim(), 'Empty asset: ' + url);
  // These pages use classic script tags, so ES module exports would break startup.
  if (url.endsWith('.js')) new Script(source, { filename: url });
}
console.log(`Verified ${assets.size} assets across ${pages.length} Mini App pages`);
