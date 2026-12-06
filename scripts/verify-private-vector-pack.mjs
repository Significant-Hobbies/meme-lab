// Read back immutable private D1 pages without printing their contents. Choose a remote explicitly.
import {execFile} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {expectedRows, validateCatalogueRelease} from './private-vector-catalogue.mjs';
import {pageHash} from '../worker/src/private-vector-index.mjs';

const exec = promisify(execFile), arg = name => process.argv.find(value => value.startsWith('--'+name+'='))?.slice(name.length+3);
const path = arg('manifest'), database = arg('database');
const remote = process.argv.includes('--remote'), local = process.argv.includes('--local');
if (!path || !database || remote === local || !/^[a-zA-Z0-9_-]+$/.test(database))
  throw Error('Specify --manifest=<release.json>, --database=<binding>, and exactly one of --local or --remote.');
const manifest = JSON.parse(await readFile(path));
const records = await expectedRows();
validateCatalogueRelease(manifest, records);
const {revision,...descriptor} = manifest;
const root = fileURLToPath(new URL('..',import.meta.url));
for (const [ordinal,expected] of descriptor.pages.entries()) {
  const selection = "SELECT metadata,payload FROM private_vector_pages WHERE revision='" + revision + "' AND ordinal=" + ordinal;
  const mode = remote ? ['--remote'] : ['--local',...(arg('persist-to') ? ['--persist-to',arg('persist-to')] : [])];
  let stdout;
  try {
    ({stdout} = await exec('pnpm',['exec','wrangler','d1','execute',database,...mode,'--json','--command',selection],{cwd:root,maxBuffer:4*1024*1024}));
  } catch {
    throw Error('Private D1 readback failed at page ' + ordinal);
  }
  const [result] = JSON.parse(stdout);
  const page = result?.results?.[0];
  if (!result?.success || result.results.length !== 1 || await pageHash(page.metadata,page.payload) !== expected)
    throw Error('Private D1 page failed readback at ' + ordinal);
}
console.log(JSON.stringify({verified:true,revision,records:records.size,pages:descriptor.pages.length,mode:remote?'remote':'local'}));
