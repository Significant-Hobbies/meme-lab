// The release manifest contains only content hashes and counts. Embeddings stay in D1.
export const DIMENSIONS = 768;
export const PAGE_ROWS = 256;
const MAX_PAGES = 32;
const PAGE_BATCH = 4;
const RETRY_MS = 60_000;
const states = new WeakMap();

export async function pageHash(metadata, payload) {
  const bytes = new TextEncoder().encode(metadata + '\n' + payload);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, byte => byte.toString(16).padStart(2,'0')).join('');
}

export function validateManifest(manifest) {
  const digest = /^[a-f0-9]{64}$/;
  if (manifest?.model !== '@cf/baai/bge-base-en-v1.5' || manifest.pooling !== 'cls' || !digest.test(manifest.catalogue) ||
      !digest.test(manifest.revision) || !Array.isArray(manifest.pages) ||
      !Number.isSafeInteger(manifest.count) || manifest.count < 1 ||
      manifest.pages.length !== Math.ceil(manifest.count / PAGE_ROWS) ||
      manifest.pages.length > MAX_PAGES || !manifest.pages.every(hash => digest.test(hash)))
    throw Error('Invalid private vector release.');
}

async function loadIndex(db, manifest) {
  validateManifest(manifest);
  const {count, revision, pages} = manifest;
  const vectors = new Float32Array(count * DIMENSIONS);
  const norms = new Float64Array(count);
  const records = [];
  for (let start = 0; start < pages.length; start += PAGE_BATCH) {
    const end = Math.min(start + PAGE_BATCH, pages.length);
    const {results} = await db.prepare(
      'SELECT ordinal, metadata, payload FROM private_vector_pages ' +
      'WHERE revision = ? AND ordinal >= ? AND ordinal < ? ORDER BY ordinal'
    ).bind(revision, start, end).all();
    if (results.length !== end - start) throw Error('Missing private vector page.');
    for (let i = 0; i < results.length; i++) {
      const {ordinal, metadata, payload} = results[i];
      if (ordinal !== start + i || await pageHash(metadata, payload) !== pages[ordinal])
        throw Error('Private vector checksum mismatch.');
      const rows = JSON.parse(metadata);
      const bytes = Uint8Array.fromBase64?.(payload) ?? Uint8Array.from(atob(payload), c => c.charCodeAt(0));
      const expected = Math.min(PAGE_ROWS, count - records.length);
      if (rows.length !== expected || bytes.length !== expected * DIMENSIONS * 4)
        throw Error('Invalid private vector page length.');
      vectors.set(new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4), records.length * DIMENSIONS);
      for (const row of rows) {
        const index = records.length;
        const offset = index * DIMENSIONS;
        let squared = 0;
        for (let j = 0; j < DIMENSIONS; j++) squared += vectors[offset+j] ** 2;
        if (!Number.isFinite(squared) || squared <= 0) throw Error('Invalid private vector.');
        norms[index] = Math.sqrt(squared);
        records.push(row);
      }
    }
  }
  return makeIndex(vectors, norms, records);
}

// Keep only completed memory in an isolate. A simultaneous cold request can use the
// existing guarded provider without awaiting another request's D1 I/O.
export async function getPrivateIndex(db, manifest) {
  if (!db || !manifest) return null;
  const previous = states.get(db);
  if (previous?.manifest === manifest) {
    if (previous.index) return previous.index;
    if (previous.loading || Date.now() < previous.retryAfter) return null;
  }
  const state = {manifest, loading:true};
  states.set(db, state);
  try {
    state.index = await loadIndex(db, manifest);
    return state.index;
  } catch {
    console.warn('Private vector release unavailable; using guarded fallback.');
    state.retryAfter = Date.now() + RETRY_MS;
    return null;
  } finally {
    state.loading = false;
  }
}

function makeIndex(vectors, norms, records) {
  // Four filtered view queries share one dot-product scan for one embedding.
  const byQuery = new WeakMap();
  return {
    async query(input, {topK, filter = {}}) {
      if (!Number.isInteger(topK) || topK < 1 || topK > 50 ||
          !Object.keys(filter).every(key => ['view','control','core'].includes(key)))
        throw Error('Invalid private search options.');
      let scores = byQuery.get(input);
      if (!scores) {
        if (input.length !== DIMENSIONS || !input.every(Number.isFinite)) throw Error('Invalid query vector.');
        const vector = Float32Array.from(input);
        const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
        if (!Number.isFinite(norm) || !norm) throw Error('Invalid query vector.');
        scores = new Float64Array(records.length);
        for (let i = 0; i < records.length; i++) {
          let dot = 0;
          const offset = i * DIMENSIONS;
          for (let j = 0; j < DIMENSIONS; j++) dot += vectors[offset+j] * vector[j];
          scores[i] = dot / (norm * norms[i]);
        }
        byQuery.set(input, scores);
      }
      const top = [];
      for (let i = 0; i < records.length; i++) {
        const meta = records[i][1];
        if ((filter.view !== undefined && filter.view !== meta.view) ||
            (filter.control !== undefined && filter.control !== meta.control) ||
            (filter.core !== undefined && filter.core !== meta.core)) continue;
        // Pack rows are in vector-ID order, so equal scores retain that order.
        if (top.length === topK && scores[i] <= scores[top.at(-1)]) continue;
        let slot = top.length;
        while (slot > 0 && scores[i] > scores[top[slot-1]]) slot--;
        top.splice(slot, 0, i);
        if (top.length > topK) top.pop();
      }
      return {matches:top.map(i => ({id:records[i][0], metadata:records[i][1], score:scores[i]}))};
    }
  };
}
