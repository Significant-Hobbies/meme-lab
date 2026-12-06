import test from 'node:test';
import assert from 'node:assert/strict';
import {getPrivateIndex, DIMENSIONS, pageHash} from '../worker/src/private-vector-index.mjs';
import {retrieveCandidates} from '../worker/src/retrieval.mjs';
import {BudgetUnavailableError} from '../worker/src/ai-budget.mjs';
import {retrievalCatalogue} from '../worker/src/catalogue.mjs';

async function fixture() {
  const ids = retrievalCatalogue.filter(record => record.catalogue_status === 'active' &&
    (!record.canonical_id || record.canonical_id === record.id)).slice(0,3).map(r=>r.id);
  const metadata = [], numbers = [];
  for (const [position,id] of ids.entries()) {
    for (const view of ['example','meaning']) {
      metadata.push([id+'-'+view,{catalogue_id:id,name:id,view,core:position===1,control:position===0}]);
      const vector = new Float32Array(DIMENSIONS);
      vector[0] = position < 2 ? 1 : 0;
      vector[1] = position === 2 ? 1 : 0;
      numbers.push(...vector);
    }
  }
  const payload = Buffer.from(Float32Array.from(numbers).buffer).toString('base64');
  const page = {ordinal:0,metadata:JSON.stringify(metadata),payload};
  const hash = await pageHash(page.metadata,page.payload);
  const manifest = {model:'@cf/baai/bge-base-en-v1.5',pooling:'cls',catalogue:'0'.repeat(64),revision:hash,count:6,pages:[hash]};
  const calls = [];
  const db = {prepare(sql) {
    assert.match(sql,/revision = \? AND ordinal >= \? AND ordinal < \?/);
    return {bind(...params) {
      calls.push(params);
      return {async all(){return {results:[page]};}};
    }};
  }};
  const input = Array(DIMENSIONS).fill(0);
  input[0] = 1;
  return {ids,manifest,page,db,input,calls};
}

test('private picker uses the usual gateway and both views, retains the core reserve, and skips Vectorize admission',async ()=>{
  const {ids,manifest,db,input,calls} = await fixture();
  const gateway = [];
  const env = {DB:db,FREE_AI:{async run(...args){gateway.push(args);return {data:[input]};}}};
  const first = await retrieveCandidates(env,'test comment',2,manifest);
  assert.deepEqual(first.map(x=>x.id),ids.slice(0,2));
  assert.deepEqual(await retrieveCandidates(env,'test comment',2,manifest),first);
  assert.deepEqual(gateway[0],['meme-lab',manifest.model,{text:['test comment'],pooling:'cls'}]);
  assert.equal(gateway.length,2);
  assert.deepEqual(calls,[[manifest.revision,0,1]]);
});

test('private queries preserve metadata, exact control/core filters, ties and fallback ordering',async ()=>{
  const {ids,manifest,db,input} = await fixture();
  const index = await getPrivateIndex(db,manifest);
  const search = async filter => (await index.query(input,{topK:5,filter})).matches;
  assert.deepEqual((await search({view:'meaning',control:false})).map(x=>x.metadata.catalogue_id),ids.slice(1));
  assert.deepEqual((await search({view:'example',core:true})).map(x=>x.id),[ids[1]+'-example']);
  assert.deepEqual((await search({core:true,control:true})),[]);
  assert.deepEqual((await search({})).slice(0,2).map(x=>x.score),[1,1]);
  await assert.rejects(index.query(Array(DIMENSIONS).fill(0),{topK:3}),/Invalid query/);
  await assert.rejects(index.query(input,{topK:3,filter:{typo:true}}),/Invalid private search/);
});

test('missing, corrupt, stale or disabled packs cannot bypass closed provider admission',async ()=>{
  const {manifest,db,page,calls} = await fixture();
  const env = {DB:db,FREE_AI:{run(){assert.fail('embedding without admission');}},MEME_INDEX:{query(){assert.fail('unmetered Vectorize query');}}};
  await assert.rejects(retrieveCandidates(env,'test',2),BudgetUnavailableError);
  assert.equal(calls.length,0);
  page.metadata = '[]';
  await assert.rejects(retrieveCandidates(env,'test',2,manifest),BudgetUnavailableError);
  await assert.rejects(retrieveCandidates(env,'test',2,manifest),BudgetUnavailableError);
  assert.equal(calls.length,1);
  assert.equal(await getPrivateIndex(db,{...manifest,pooling:'mean'}),null);
  assert.equal(calls.length,1);
});

test('concurrent cold requests do not await or reuse another request’s D1 operation',async ()=>{
  const {page,manifest} = await fixture();
  let resolve;
  const pending = new Promise(done=>{resolve=done;});
  const db={prepare:()=>({bind:()=>({all:()=>pending})})};
  const first=getPrivateIndex(db,manifest);
  assert.equal(await getPrivateIndex(db,manifest),null);
  resolve({results:[page]});
  assert.ok(await first);
  assert.strictEqual(await getPrivateIndex(db,manifest),await first);
});

test('missing search backend cannot reserve budget or call embeddings', async () => {
  const budget = {idFromName(){assert.fail('unnecessary reservation');}};
  const env = {NEURON_BUDGET:budget,FREE_AI:{run(){assert.fail('embedding without search');}}};
  await assert.rejects(retrieveCandidates(env,'example',3,null), BudgetUnavailableError);
  await assert.rejects(retrieveCandidates({NEURON_BUDGET:budget,MEME_INDEX:{query(){}}},'example',3,null), /gateway binding is unavailable/);
});

test('release check rejects invalid shape, revision and changed catalogue', async () => {
  const {createHash} = await import('node:crypto');
  const {validateCatalogueRelease, catalogueDigest} = await import('../scripts/private-vector-catalogue.mjs');
  const rows = new Map([['a',{id:'a'}]]);
  const descriptor = {model:'@cf/baai/bge-base-en-v1.5',pooling:'cls',catalogue:catalogueDigest(rows),count:1,pages:['0'.repeat(64)]};
  const revision = createHash('sha256').update(JSON.stringify(descriptor)).digest('hex');
  const release = {revision,...descriptor};
  validateCatalogueRelease(release,rows);
  assert.throws(()=>validateCatalogueRelease({...release,pages:[]},rows), /Invalid private/);
  assert.throws(()=>validateCatalogueRelease({...release,revision:'1'.repeat(64)},rows), /revision/);
  assert.throws(()=>validateCatalogueRelease(release,new Map()), /Stale/);
});

test('search reads consecutive batches and includes the last partial page', async () => {
  const pages = [];
  for (let ordinal = 0; ordinal < 5; ordinal++) {
    const count = ordinal === 4 ? 1 : 256;
    const rows = Array.from({length:count}, (_,i)=>['id-'+ordinal+'-'+i,{view:'meaning'}]);
    const matrix = new Float32Array(count * DIMENSIONS);
    for (let i=0; i<count; i++) matrix[i * DIMENSIONS + (ordinal === 4 ? 0 : 1)] = 1;
    pages.push({ordinal, metadata:JSON.stringify(rows), payload:Buffer.from(matrix.buffer).toString('base64')});
  }
  const {manifest,input} = await fixture();
  manifest.count = 1025;
  manifest.pages = await Promise.all(pages.map(p=>pageHash(p.metadata,p.payload)));
  const reads = [];
  const db = {prepare:()=>({bind:(_revision,start,end)=>({all:async()=>{
    reads.push([start,end]);
    return {results:pages.slice(start,end)};
  }})})};
  const index = await getPrivateIndex(db,manifest);
  assert.deepEqual(reads,[[0,4],[4,5]]);
  assert.equal((await index.query(input,{topK:1})).matches[0].id,'id-4-0');
});
