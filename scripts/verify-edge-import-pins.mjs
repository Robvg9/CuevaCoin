import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const root = 'supabase/functions';
const expectedVersion = '2.120.0';
async function collect(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await collect(fullPath));
    else if (/\.(?:ts|tsx|js|mjs)$/.test(entry.name)) files.push(fullPath);
  }
  return files;
}

let importCount = 0;
for (const file of await collect(root)) {
  const source = await readFile(file, 'utf8');
  const matches = [...source.matchAll(/https:\/\/esm\.sh\/@supabase\/supabase-js@([^'"\s]+)/g)];
  for (const match of matches) {
    assert.equal(match[1], expectedVersion, file + ': Supabase JS must stay pinned to ' + expectedVersion);
    importCount += 1;
  }
}
assert.equal(importCount, 11, 'expected all eleven current Edge Function SDK imports to be checked');
const html = await readFile('index.html', 'utf8');
const cdnMatches = [...html.matchAll(/https:\/\/cdn\.jsdelivr\.net\/npm\/@supabase\/supabase-js@([^/"'\s]+)/g)];
assert.equal(cdnMatches.length, 1, 'expected one Supabase JS CDN import in index.html');
assert.equal(cdnMatches[0][1], expectedVersion, 'browser Supabase JS must match the exact Edge Function version');
const serviceWorker = await readFile('service-worker.js', 'utf8');
const serviceWorkerMatches = [...serviceWorker.matchAll(/https:\/\/cdn\.jsdelivr\.net\/npm\/@supabase\/supabase-js@([^/'"\s]+)/g)];
assert.equal(serviceWorkerMatches.length, 1, 'expected one Supabase JS CDN entry in service-worker.js');
assert.equal(serviceWorkerMatches[0][1], expectedVersion, 'service worker Supabase JS must match the exact Edge Function version');
console.log('PASS — all ' + importCount + ' Edge Function imports, index.html, and service-worker.js use Supabase JS ' + expectedVersion);
