import {retrievalCatalogue as catalogue} from './catalogue.mjs';
import {reciprocalRankFuse} from './rank-fusion.mjs';
import {BudgetUnavailableError, reserveRetrievalBudget} from './ai-budget.mjs';

import {getPrivateIndex} from './private-vector-index.mjs';
import privateVectorRelease from './private-vector-release.json' with {type:'json'};

export {reciprocalRankFuse} from './rank-fusion.mjs';

export const EMBEDDING_MODEL='@cf/baai/bge-base-en-v1.5';
export const CORE_RESERVE=10;
const byId=new Map(catalogue.map(record=>[record.id,record]));

export function directRetriever(records) {
  return async()=>records;
}

export function semanticRetriever({catalogue:records,embed,query,limit=30}) {
  if(!Array.isArray(records)||records.length===0) throw new Error('Semantic retrieval needs a catalogue.');
  if(typeof embed!=='function'||typeof query!=='function') throw new Error('Semantic retrieval needs embed and query adapters.');
  if(!Number.isInteger(limit)||limit<1||limit>50) throw new Error('Semantic retrieval limit must be between 1 and 50.');
  const recordsById=new Map(records.map(record=>[record.id,record]));
  return async comment=>{
    if(typeof comment!=='string'||!comment.trim()) throw new Error('Semantic retrieval needs a comment.');
    const vector=await embed(comment);
    if(!Array.isArray(vector)||vector.length===0||vector.some(value=>typeof value!=='number'||!Number.isFinite(value))) throw new Error('Embedding adapter returned an invalid vector.');
    const matches=await query(vector,{topK:limit});
    if(!Array.isArray(matches)) throw new Error('Vector query returned an invalid result.');
    const seen=new Set();
    const shortlist=[];
    for(const match of matches) {
      const record=recordsById.get(match?.id),id=record?.canonical_id??record?.id;
      if(!record||record.catalogue_status&&record.catalogue_status!=='active'||seen.has(id)) continue;
      seen.add(id);
      shortlist.push(recordsById.get(id)??record);
      if(shortlist.length===limit) break;
    }
    if(shortlist.length===0) throw new Error('Semantic retrieval returned no known catalogue IDs.');
    return shortlist;
  };
}

export function mergeWithReserve(broadMatches,reservedMatches,{limit=30,reserve=CORE_RESERVE}={}) {
  const reservedSlots=Math.min(limit,Math.max(0,reserve));
  const broadSlots=Math.max(0,limit-reservedSlots);
  const ordered=[...broadMatches.slice(0,broadSlots),...reservedMatches.slice(0,reservedSlots),...broadMatches.slice(broadSlots)];
  const seen=new Set();
  return ordered.filter(match=>{
    const id=match?.catalogue_id??match?.id;
    return typeof id==='string'&&id&&!seen.has(id)&&seen.add(id);
  }).slice(0,limit);
}

async function retrieveViewPair(index,vector,topK,filter={}) {
  const perViewTopK=Math.min(50,Math.max(topK,30));
  const [meaningResult,exampleResult]=await Promise.all([
    index.query(vector,{topK:perViewTopK,filter:{...filter,view:'meaning'},returnMetadata:'all'}),
    index.query(vector,{topK:perViewTopK,filter:{...filter,view:'example'},returnMetadata:'all'})
  ]);
  return reciprocalRankFuse([meaningResult?.matches,exampleResult?.matches],{limit:topK});
}

export async function retrieveCandidates(env,comment,topK=30,release=privateVectorRelease) {
  const privateIndex=await getPrivateIndex(env.DB,release);
  const index=privateIndex??env.MEME_INDEX;
  if (typeof index?.query !== 'function') throw new BudgetUnavailableError('binding_missing');
  if(!env.FREE_AI||typeof env.FREE_AI.run!=='function') throw new Error('Free AI gateway binding is unavailable.');
  if (!privateIndex) await reserveRetrievalBudget(env);
  const embedded=await env.FREE_AI.run('meme-lab',EMBEDDING_MODEL,{text:[comment],pooling:'cls'});
  const vector=embedded?.data?.[0];
  if(!Array.isArray(vector)||vector.length===0) throw new Error('Embedding model returned an invalid vector.');
  const coreReserve=Math.min(CORE_RESERVE,Math.max(0,topK-1));
  const [broadMatches,coreMatches]=await Promise.all([
    retrieveViewPair(index,vector,topK),
    coreReserve>0?retrieveViewPair(index,vector,coreReserve,{core:true}):[]
  ]);
  const seen=new Set();
  const canonicalMatches=matches=>matches.flatMap(match=>{
    const record=byId.get(match.catalogue_id),canonical=byId.get(record?.canonical_id)??record;
    return canonical?.catalogue_status==='active'?[{...match,catalogue_id:canonical.id}]:[];
  });
  let candidates=mergeWithReserve(canonicalMatches(broadMatches),canonicalMatches(coreMatches),{limit:topK,reserve:coreReserve})
    .map(match=>byId.get(match.catalogue_id))
    .map(record=>byId.get(record?.canonical_id)??record)
    .filter(record=>record&&record.catalogue_status==='active'&&!seen.has(record.id)&&seen.add(record.id))
    .slice(0,topK);
  // Older Vectorize uploads may lack searchable metadata indexes. Keep the
  // matcher usable until those vectors can be reindexed with view/core filters.
  if(candidates.length===0) {
    const unfiltered=await index.query(vector,{topK:Math.min(50,topK*2),returnMetadata:'all'});
    candidates=(unfiltered?.matches??[])
      .map(match=>byId.get(match.metadata?.catalogue_id))
      .map(record=>byId.get(record?.canonical_id)??record)
      .filter(record=>record&&record.catalogue_status==='active'&&!seen.has(record.id)&&seen.add(record.id))
      .slice(0,topK);
  }
  if(candidates.length===0) throw new Error('Semantic retrieval returned no known memes.');
  return candidates;
}
