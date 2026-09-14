import { readFileSync } from 'node:fs';

/**
 * CHANGELOG.md at the repo root is the single source: GitHub shows it as-is and
 * the site shows the newest title at the top of every page, linking to the rest.
 *
 * Format: each entry starts with "## <title>", followed by paragraphs and "- "
 * bullets. That is all the renderer below understands, on purpose.
 */

export type Entry = { title: string; blocks: ({ kind: 'p'; text: string } | { kind: 'ul'; items: string[] })[] };

export function parseChangelog(md: string): Entry[] {
  const entries: Entry[] = [];
  let para: string[] = [];
  const flush = () => {
    const e = entries.at(-1);
    if (e && para.length) e.blocks.push({ kind: 'p', text: para.join(' ') });
    para = [];
  };
  for (const raw of md.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('## ')) {
      flush();
      entries.push({ title: line.slice(3).trim(), blocks: [] });
      continue;
    }
    const e = entries.at(-1);
    if (!e) continue; // preamble above the first entry is for GitHub readers only
    if (line.startsWith('- ')) {
      flush();
      const last = e.blocks.at(-1);
      if (last?.kind === 'ul') last.items.push(line.slice(2));
      else e.blocks.push({ kind: 'ul', items: [line.slice(2)] });
    } else if (line === '') {
      flush();
    } else {
      para.push(line);
    }
  }
  flush();
  return entries;
}

/** Read once at startup. A missing file just means no banner, never a crash. */
export function loadChangelog(path = new URL('../CHANGELOG.md', import.meta.url)): Entry[] {
  try {
    return parseChangelog(readFileSync(path, 'utf8'));
  } catch {
    return [];
  }
}
