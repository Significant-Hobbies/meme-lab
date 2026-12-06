import {validateManifest} from '../worker/src/private-vector-index.mjs';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {hostedVectorId, semanticText, exampleText} from '../src/catalogue-index.mjs';
import {hostedRetrievalCatalogue} from '../worker/src/catalogue.mjs';

export async function expectedRows() {
  const legacy = JSON.parse(await readFile(new URL('../worker/tools/stage-3000-catalogue.json', import.meta.url)));
  const expected = new Map();
  for (const [index, record] of [...legacy,...hostedRetrievalCatalogue].entries()) {
    for (const view of ['meaning','example']) {
      const id = index < legacy.length ? 'meme-' + String(index+1).padStart(4,'0') + '-' + view : hostedVectorId(record.id,view);
      expected.set(id, {catalogue_id:record.id, name:record.name, control:index<30, core:record.core===true,
        view, canonical_id:record.canonical_id ?? record.id, text:view === 'meaning' ? semanticText(record) : exampleText(record)});
    }
  }
  return expected;
}

export const catalogueDigest = expected => createHash('sha256').update(JSON.stringify([...expected])).digest('hex');

export function validateCatalogueRelease(manifest, records) {
  validateManifest(manifest);
  const {revision, ...descriptor} = manifest;
  if (revision !== createHash('sha256').update(JSON.stringify(descriptor)).digest('hex'))
    throw Error('Invalid release revision.');
  if (records.size !== descriptor.count || catalogueDigest(records) !== descriptor.catalogue)
    throw Error('Stale catalogue manifest.');
}
