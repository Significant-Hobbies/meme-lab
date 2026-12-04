// Generate privately held D1 import files. This command performs no network operations.
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {mkdir, realpath, writeFile} from 'node:fs/promises';
import {dirname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {expectedRows, catalogueDigest} from './private-vector-catalogue.mjs';
import {DIMENSIONS, PAGE_ROWS, pageHash} from '../worker/src/private-vector-index.mjs';
import privateVectorRelease from '../worker/src/private-vector-release.json' with {type:'json'};

const root = fileURLToPath(new URL('..', import.meta.url));
const sha = input => createHash('sha256').update(input).digest('hex');
const sql = value => "'" + value.replaceAll("'", "''") + "'";
const providerIndex = 'meme-lab-catalogue-stage-3000';
const model = '@cf/baai/bge-base-en-v1.5';
const arg = name => process.argv.find(value => value.startsWith('--' + name + '='))?.slice(name.length + 3);

async function* sourceRows(file) {
  if (file.endsWith('.sqlite')) {
    const db = new DatabaseSync(file, {readOnly:true});
    try {
      for (const row of db.prepare('SELECT id,dimension,namespace,metadata,payload,sha256 FROM vectors WHERE idx=? ORDER BY id').iterate(providerIndex)) {
        if (row.dimension !== DIMENSIONS || row.namespace || row.payload.length !== DIMENSIONS*4 || sha(row.payload) !== row.sha256)
          throw Error('Invalid archived vector checksum, dimension or namespace.');
        yield {id:row.id, metadata:JSON.parse(row.metadata), bytes:Buffer.from(row.payload)};
      }
    } finally { db.close(); }
    return;
  }
  const lines = createInterface({input:createReadStream(file), crlfDelay:Infinity});
  for await (const line of lines) {
    if (!line.trim()) continue;
    const {id,metadata,values,namespace} = JSON.parse(line);
    if (namespace || !Array.isArray(values) || values.length !== DIMENSIONS || !values.every(Number.isFinite))
      throw Error('Invalid vector record.');
    const bytes = Buffer.alloc(DIMENSIONS*4);
    values.forEach((value,j)=>bytes.writeFloatLE(value,j*4));
    yield {id,metadata,bytes};
  }
}

const expected = await expectedRows();
const catalogueHash = catalogueDigest(expected);
if (process.argv.includes('--catalogue-digest')) {
  console.log(catalogueHash);
} else if (process.argv.includes('--check-release')) {
  if (privateVectorRelease && privateVectorRelease.catalogue !== catalogueHash)
    throw Error('Published vector release needs a catalogue refresh.');
} else {
  const input = arg('source'), out = arg('out');
  if (arg('source-catalogue') !== catalogueHash)
    throw Error('The source-catalogue digest from embedding publication must match this catalogue.');
  if (!input || !out) throw Error('Provide --source=<full private .sqlite archive or NDJSON> and --out=<new private directory>.');
  const directory = join(await realpath(dirname(resolve(out))), resolve(out).split(sep).at(-1));
  const fromRepo = relative(await realpath(root),directory);
  if (!fromRepo.startsWith('..' + sep) && !isAbsolute(fromRepo)) throw Error('Pack output must be outside the repository.');
  const rows = new Map();
  for await (const {id,metadata,bytes} of sourceRows(input)) {
    const item = expected.get(id);
    if (!item || rows.has(id) || metadata?.stage !== 3000 ||
        ['catalogue_id','name','view','control','core'].some(k => metadata[k] !== item[k]) ||
        (metadata.canonical_id ?? metadata.catalogue_id) !== item.canonical_id)
      throw Error('Unexpected, duplicate or stale catalogue metadata for ' + id);
    let norm = 0;
    for (let j=0;j<DIMENSIONS;j++) norm += bytes.readFloatLE(j*4) ** 2;
    if (!Number.isFinite(norm) || !norm) throw Error('Invalid vector values for ' + id);
    rows.set(id, {id, metadata, bytes});
  }
  if (rows.size !== expected.size || rows.size > PAGE_ROWS*32) throw Error('Pack membership is incomplete or exceeds the supported bound.');
  const sorted = [...rows.keys()].sort().map(id => rows.get(id));
  const pages = [];
  for (let offset=0;offset<sorted.length;offset+=PAGE_ROWS) {
    const group = sorted.slice(offset,offset+PAGE_ROWS);
    const metadata = JSON.stringify(group.map(row => [row.id,row.metadata]));
    const payload = Buffer.concat(group.map(row => row.bytes)).toString('base64');
    pages.push({metadata,payload,digest:await pageHash(metadata,payload)});
  }
  const descriptor = {model,pooling:'cls',catalogue:catalogueHash,count:rows.size,pages:pages.map(page => page.digest)};
  const revision = sha(JSON.stringify(descriptor)), release = {revision,...descriptor};
  // The new directory is private and exclusive. Never overwrite another export.
  await mkdir(directory,{mode:0o700});
  for (const [ordinal,{metadata,payload}] of pages.entries()) {
    // All statements, including each insert, remain below D1's SQL text limit.
    // Scoped staging makes interrupted imports idempotent and retains older releases.
    const scope = 'revision=' + sql(revision) + ' AND ordinal=' + ordinal;
    const statements = [
      'CREATE TABLE IF NOT EXISTS private_vector_parts (revision TEXT, ordinal INTEGER, kind INTEGER, seq INTEGER, body TEXT, PRIMARY KEY(revision,ordinal,kind,seq)) WITHOUT ROWID;'
    ];
    for (const [kind,value] of [metadata,payload].entries()) {
      const parts = value.match(/[\s\S]{1,20000}/gu);
      for (const [seq,part] of parts.entries())
        statements.push('INSERT OR IGNORE INTO private_vector_parts VALUES (' + [sql(revision),ordinal,kind,seq,sql(part)].join(',') + ');');
    }
    const combine = kind => "(SELECT group_concat(body,'') FROM (SELECT body FROM private_vector_parts WHERE " + scope + ' AND kind=' + kind + ' ORDER BY seq))';
    statements.push('INSERT OR IGNORE INTO private_vector_pages VALUES (' + [sql(revision),ordinal,combine(0),combine(1)].join(',') + ');');
    statements.push('DELETE FROM private_vector_parts WHERE ' + scope + ';');
    await writeFile(join(directory,'page-' + String(ordinal).padStart(3,'0') + '.sql'),statements.join('\n')+'\n',{mode:0o600,flag:'wx'});
  }
  await writeFile(join(directory,'release.json'), JSON.stringify(release,null,2) + '\n',{mode:0o600,flag:'wx'});
  console.log(JSON.stringify({revision,records:rows.size,pages:pages.length,catalogue:catalogueHash}));
}
