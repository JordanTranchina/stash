/**
 * Unit tests for the noise filter in the save-page Edge Function.
 *
 * WordPress's Genesis theme puts "content-sidebar" on <body> and on the div
 * around the article. The filter took both for a sidebar and removed them, so
 * the save had a title but no text.
 *
 * The helpers are plain JavaScript apart from their type annotations, so they
 * are read from index.ts rather than mirrored. A small fake DOM is enough
 * because they only use tagName, getAttribute, querySelector(All) and remove.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const source = fs.readFileSync(
  path.join(__dirname, '..', '..', 'supabase', 'functions', 'save-page', 'index.ts'), 'utf8');

function loadRemoveNoise() {
  const start = source.indexOf('const NOISE_RE');
  const end = source.indexOf('// Resolve an image/link URL');
  const js = source.slice(start, end).replace(/: (?:any|boolean)\b/g, '');
  return new Function(`${js}; return removeNoise;`)();
}

function el(tagName, className, { h1 = false } = {}) {
  const node = {
    tagName,
    removed: false,
    getAttribute: (name) => (name === 'class' ? className : null),
    querySelector: (selector) => (selector === 'h1' && h1 ? {} : null),
    remove() { node.removed = true; },
  };
  return node;
}

function run(...nodes) {
  loadRemoveNoise()({
    querySelectorAll: (selector) => (selector.startsWith('[class]') ? nodes : []),
  });
  return nodes.map((n) => n.removed);
}

describe('removeNoise', () => {
  test('keeps layout wrappers that hold the article', () => {
    expect(run(
      el('BODY', 'single-post content-sidebar'),
      el('DIV', 'content-sidebar-wrap', { h1: true }),
    )).toEqual([false, false]);
  });

  test('still removes real sidebars, related posts and newsletter prompts', () => {
    expect(run(
      el('DIV', 'sidebar'),
      el('SECTION', 'related posts'),
      el('DIV', 'newsletter'),
    )).toEqual([true, true, true]);
  });

  test('keeps ordinary content', () => {
    expect(run(el('DIV', 'entry-content'))).toEqual([false]);
  });
});
