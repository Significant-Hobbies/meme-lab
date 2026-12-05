import { readFile } from 'node:fs/promises';
import { browseCatalogue, catalogueViews } from '../src/catalogue-model.mjs';
import { clipSource } from '../worker/src/clip-captions.mjs';
import { creationMediaUrl, templateFor } from '../worker/src/meme-templates.mjs';

const origin = 'https://memes.significanthobbies.com';
const catalogueUrl = new URL('../worker/public/catalogue-v2.json', import.meta.url);

export const maxPageSize = 20;

function toolReference(record) {
  return {
    id: record.id,
    title: record.name,
    reference_url: origin + '/memes/' + encodeURIComponent(record.id),
    format: record.media_type,
    reactions: record.facets.reactions,
    contexts: record.facets.contexts,
    intensity: record.facets.intensity,
    resolution: record.quality?.encoded_resolution ?? null,
    media_status: record.media_status,
    editorial: record.review.state === 'editorial',
  };
}

function shortText(value) {
  return typeof value === 'string' ? value.slice(0, 600) : null;
}

function safeLink(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  const url = URL.parse(value);
  return url?.protocol === 'https:' && !url.username && !url.password ? url.href : null;
}

export async function readCatalogue() {
  const model = JSON.parse(await readFile(catalogueUrl, 'utf8'));
  const records = catalogueViews(model);
  const byId = new Map(records.map((record) => [record.id, record]));
  const canonicalById = new Map(model.references.map((row) => [row.id, row.canonical_id]));
  const assets = new Map(model.assets.map((asset) => [asset.id, asset]));
  const references = new Map(model.references.map((row) => [row.id, row]));
  const shelves = new Set(model.collections.map((shelf) => shelf.id));
  const snapshot = { schema_version: model.schema_version, reference_count: records.length };

  return {
    filters() {
      return {
        snapshot,
        taxonomy: model.taxonomy,
        collections: model.collections.map(({ id, title, description }) => ({
          id, title, description,
        })),
        formats: ['image', 'gif'],
        resolutions: ['720', '1080'],
      };
    },

    search({ limit, offset, collection, ...filters }) {
      if (collection !== 'all' && collection !== 'selected' && !shelves.has(collection)) {
        return null;
      }
      const matches = browseCatalogue(records, {
        ...filters, collection, collections: model.collections,
      });
      const items = matches.slice(offset, offset + limit).map(toolReference);
      const end = offset + items.length;
      return {
        snapshot,
        items,
        total: matches.length,
        next_offset: end < matches.length ? end : null,
      };
    },

    captionTemplate(id) {
      const record = byId.get(canonicalById.get(id));
      if (!record) return null;
      const profile = templateFor(record);
      return profile ? { record, profile } : null;
    },

    editableImage(id) {
      const record = byId.get(canonicalById.get(id));
      return creationMediaUrl(record) ? record : null;
    },

    clip(id) {
      const record = byId.get(canonicalById.get(id));
      return clipSource(record) ? record : null;
    },

    reference(id) {
      const canonicalId = canonicalById.get(id);
      const record = byId.get(canonicalId);
      if (!record) return null;
      const asset = assets.get(references.get(canonicalId).asset_ids[0]);
      return {
        snapshot,
        item: {
          ...toolReference(record),
          requested_id: id,
          summary: shortText(record.message),
          use_when: shortText(record.example_context),
          avoid_when: shortText(record.near_miss_context),
          source: {
            title: shortText(record.provenance?.source_title),
            url: safeLink(record.provenance?.source_url),
          },
          rights: {
            state: asset.rights.state,
            attribution: shortText(asset.rights.attribution),
            license_url: safeLink(asset.rights.license_url),
          },
        },
      };
    },
  };
}
