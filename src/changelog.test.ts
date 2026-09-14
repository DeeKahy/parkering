import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseChangelog, loadChangelog } from './changelog.ts';
import { changelogPage, loginPage } from './views.ts';

test('entries are split on ## and keep paragraphs and bullets apart', () => {
  const md = `# Changelog\n\nPreamble for GitHub.\n\n## Newer\n\nLine one\nline two.\n\n- a\n- b\n\n## Older <b>\n\nText.\n`;
  assert.deepEqual(parseChangelog(md), [
    { title: 'Newer', blocks: [{ kind: 'p', text: 'Line one line two.' }, { kind: 'ul', items: ['a', 'b'] }] },
    { title: 'Older <b>', blocks: [{ kind: 'p', text: 'Text.' }] },
  ]);
});

test('the real CHANGELOG.md parses and has no em dashes', () => {
  const entries = loadChangelog();
  assert.ok(entries.length > 0);
  const raw = JSON.stringify(entries);
  assert.ok(!raw.includes('—'), 'house style: no em dashes');
});

test('pages show only the latest title as a link, and escape it', () => {
  const html = loginPage();
  assert.equal((html.match(/class="news"/g) ?? []).length, 1);
  assert.match(html, /href="\/changelog"/);
  const page = changelogPage([{ title: '<script>', blocks: [{ kind: 'p', text: 'x' }] }]);
  assert.ok(!page.includes('<script>') && page.includes('&lt;script&gt;'));
  assert.ok(!page.includes('class="news"'), 'no banner on the changelog itself');
});
