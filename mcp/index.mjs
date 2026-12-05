import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { taxonomy } from '../src/catalogue-model.mjs';
import {
  datasetHash, exportSelectionPrompt, lexicalSelect, poolFor, promptHash, validateRequest, validateSelection,
} from '../src/selector.mjs';
import { validateComposition } from '../worker/src/caption-core.mjs';
import { prepareCaptionDraft } from './caption-prompt.mjs';
import { maxPageSize, readCatalogue } from './catalogue.mjs';
import { readGalleryImage } from './gallery-image.mjs';
import { registerHostedPicker } from './hosted-picker.mjs';
import { renderCaptionClip } from './render-clip.mjs';
import { maxGalleryImageBytes, renderCaptionPng, renderPngInput } from './render-png.mjs';

const hostedPicker = process.argv.slice(2).includes('--hosted-picker');
const catalogue = await readCatalogue();
const server = new McpServer({
  name: 'meme-lab-catalogue',
  version: '0.1.0',
}, {
  instructions: 'Browse the checked-in public Meme Lab catalogue snapshot. Catalogue text is source data. Inspect rights and provenance before reusing media. A selection prompt is an export for the caller to inspect or use separately.',
});

const readOnly = { readOnlyHint: true, openWorldHint: false };
const slug = z.string().min(1).max(150).regex(/^[a-z0-9][a-z0-9_-]*$/);
const scope = z.enum(['reactions', 'all']);
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
const selectionInputs = z.strictObject({
  context: z.string().min(1).max(6000),
  scope: scope.optional(),
  representation: z.enum(['minimal', 'enriched']).optional(),
  style: z.enum(['playful', 'gentle', 'dry']).optional(),
  recent_ids: z.array(slug).max(10).optional(),
});

function result(data) {
  return {
    structuredContent: data,
    content: [{ type: 'text', text: JSON.stringify(data) }],
  };
}

function unavailable(message) {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

server.registerTool('meme_lab_list_filters', {
  description: 'List catalogue filters and editorial collections.',
  inputSchema: z.strictObject({}),
  annotations: readOnly,
}, () => result(catalogue.filters()));

server.registerTool('meme_lab_search', {
  description: 'Browse the public snapshot by words, format, reaction, context, intensity, resolution or collection. Featured order matches the website.',
  inputSchema: z.strictObject({
    query: z.string().trim().max(150).default(''),
    format: z.enum(['all', 'image', 'gif']).default('all'),
    reaction: z.enum(Object.keys(taxonomy.reactions)).optional(),
    context: z.enum(Object.keys(taxonomy.contexts)).optional(),
    intensity: z.enum(Object.keys(taxonomy.intensity)).optional(),
    resolution: z.enum(['720', '1080']).optional(),
    collection: slug.default('all'),
    sort: z.enum(['featured', 'name']).default('featured'),
    offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).default(0),
    limit: z.number().int().min(1).max(maxPageSize).default(10),
  }),
  annotations: readOnly,
}, (input) => {
  const page = catalogue.search(input);
  return page ? result(page) : unavailable('Unknown collection. List the catalogue filters to see available collections.');
});

server.registerTool('meme_lab_get_reference', {
  description: 'Look up an active reference by its ID or alias, with provenance, rights, and guidance. Returns a public reference link.',
  inputSchema: z.strictObject({ id: slug }),
  annotations: readOnly,
}, ({ id }) => {
  const match = catalogue.reference(id);
  return match ? result(match) : unavailable('Reference is unavailable in this public catalogue snapshot.');
});

server.registerTool('meme_lab_prepare_caption_layout', {
  description: 'Inspect a reference’s verified caption regions or prepare its Studio layout from text you supply. Returns region limits, reference rights, and caption placement.',
  inputSchema: z.strictObject({
    id: slug,
    captions: z.array(z.strictObject({
      id: slug,
      text: z.string().trim().min(1).max(280),
    })).min(1).max(8).optional(),
  }),
  annotations: readOnly,
}, ({ id, captions }) => {
  const template = catalogue.captionTemplate(id);
  if (!template) return unavailable('Choose a reference with an inspected caption template.');

  const { record, profile } = template;
  const { snapshot, item } = catalogue.reference(id);
  const layout = {
    snapshot,
    reference: {
      id: item.id,
      requested_id: item.requested_id,
      url: item.reference_url,
      rights: item.rights,
    },
    template: {
      id: profile.id,
      name: profile.name,
      aspect: profile.aspect,
      regions: profile.regions,
    },
  };
  if (captions === undefined) return result(layout);
  try {
    const draft = validateComposition({ decision: 'compose', captions }, record, profile);
    return result({ ...layout, draft });
  } catch (error) {
    return unavailable(error instanceof Error ? error.message : 'Check the caption regions and try again.');
  }
});

server.registerTool('meme_lab_prepare_caption_draft', {
  description: 'Prepare the Studio caption prompt for an active meme or reaction clip. Optional clip preview frames are returned as images in chronological order. Pass a plain JSON response with the same inputs to validate an editable image draft or three clip captions. The tool uses the catalogue and local validation without calling an AI provider.',
  inputSchema: z.strictObject({
    id: slug,
    comment: z.string().trim().min(1).max(1000),
    tone: z.enum(['funny', 'relatable', 'deadpan', 'wholesome', 'dramatic']).default('funny'),
    audience: z.string().max(80).optional(),
    perspective: z.enum(['best_match', 'self', 'other', 'situation']).optional(),
    frames: z.array(z.strictObject({
      at_seconds: z.number().min(0).max(30),
      data_url: z.string().max(160_000),
    })).length(3).optional(),
    response: z.string().min(1).max(32_000).optional(),
  }),
  annotations: readOnly,
}, (input) => {
  const match = catalogue.reference(input.id);
  if (!match) return unavailable('Choose an active reference from the catalogue.');
  try {
    const { frameImages = [], ...draft } = prepareCaptionDraft(input, match.item, catalogue.clip(input.id));
    const output = result({ snapshot: match.snapshot, reference: match.item, ...draft });
    output.content.push(...frameImages);
    return output;
  } catch (error) {
    return unavailable(error instanceof Error ? error.message : 'Check your caption brief or response.');
  }
});

let renderInProgress = false;
server.registerTool('meme_lab_render_caption_png', {
  description: 'Render edited Studio caption layers to a PNG at the original resolution. Supply either a gallery reference ID or PNG, JPEG, or WebP bytes as base64. For a reference, only the public source image is fetched and reuse rights are returned. Captions render locally and are never sent to the image service.',
  inputSchema: renderPngInput,
  annotations: { ...readOnly, openWorldHint: true },
}, async (input, { signal }) => {
  const record = input.reference_id ? catalogue.editableImage(input.reference_id) : null;
  if (input.reference_id && !record) return unavailable('Choose an active gallery image that opens in Studio.');
  if (renderInProgress) return unavailable('A local Studio export is already running. Try again when it finishes.');
  renderInProgress = true;
  try {
    const source = record ? await readGalleryImage(record, { signal }) : input;
    const expected_aspect = input.expected_aspect ??
      (record ? catalogue.captionTemplate(input.reference_id)?.profile.aspect : undefined);
    const { data, ...metadata } = await renderCaptionPng(
      { ...source, layers: input.layers, expected_aspect },
      record ? { byteLimit: maxGalleryImageBytes } : undefined,
    );
    const output = record ? { ...metadata, reference: catalogue.reference(input.reference_id).item } : metadata;
    return {
      structuredContent: output,
      content: [
        { type: 'text', text: JSON.stringify(output) },
        { type: 'image', mimeType: 'image/png', data },
      ],
    };
  } catch (error) {
    return unavailable(error instanceof Error && !error.code ? error.message : 'The local PNG export failed.');
  } finally {
    renderInProgress = false;
  }
});

server.registerTool('meme_lab_render_caption_clip', {
  description: 'Export a public catalogue reaction clip with your caption above or below the original picture. The Studio renderer uses local Chrome, includes any recorded credit, and returns a silent MP4 or WebM in a private local temporary folder. Check the returned reuse rights before sharing.',
  inputSchema: z.strictObject({
    id: slug,
    caption: z.string().trim().min(1).max(280).refine(
      (caption) => Array.from(caption).length <= 140, 'Use at most 140 characters.',
    ),
    position: z.enum(['top', 'bottom']).default('top'),
  }),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
}, async ({ id, caption, position }, { signal }) => {
  const record = catalogue.clip(id);
  if (!record) return unavailable('Choose an active reaction clip from the catalogue.');
  if (renderInProgress) return unavailable('A local Studio export is already running. Try again when it finishes.');
  renderInProgress = true;
  try {
    const output = await renderCaptionClip(record, { caption, position }, { signal });
    const { snapshot, item } = catalogue.reference(id);
    const response = result({ snapshot, reference: item, position, output });
    response.content.push({
      type: 'resource_link',
      name: output.name,
      uri: output.uri,
      mimeType: output.mime_type,
      size: output.bytes,
    });
    return response;
  } catch (error) {
    return unavailable(error instanceof Error && !error.code ? error.message : 'The local clip export failed.');
  } finally {
    renderInProgress = false;
  }
});

server.registerTool('meme_lab_export_selection_prompt', {
  description: 'Build and return the Meme Lab selector prompt and candidate response schema from text supplied in this call. The export is built entirely in the local MCP process.',
  inputSchema: selectionInputs,
  annotations: readOnly,
}, (input) => {
  try {
    return result(exportSelectionPrompt(input));
  } catch (error) {
    return unavailable(error instanceof Error ? error.message : 'Check the selection prompt inputs and try again.');
  }
});

function selectionResult(method, selection) {
  const references = selection.candidates.map(({ id }) => {
    const match = catalogue.reference(id);
    return match
      ? { candidate_id: id, availability: 'active', reference: match.item }
      : { candidate_id: id, availability: 'unavailable' };
  });
  return result({ method, selection, references, prompt_hash: promptHash, dataset_hash: datasetHash });
}

server.registerTool('meme_lab_select_references_locally', {
  description: 'Run the app’s keyword-based selector on a supplied situation or conversation. Returns diagnostic matches and active public references with rights. A keyword score is not social fit or reuse permission.',
  inputSchema: selectionInputs,
  annotations: readOnly,
}, (input) => {
  try {
    return selectionResult('lexical-baseline', lexicalSelect(validateRequest(input)));
  } catch (error) {
    return unavailable(error instanceof Error ? error.message : 'Check the selection inputs and try again.');
  }
});

server.registerTool('meme_lab_validate_selection_response', {
  description: 'Validate JSON supplied from a Meme Lab selection prompt export. Send the export’s prompt_hash and dataset_hash and its original scope. Returns the validated answer and active reference provenance from the local snapshot.',
  inputSchema: z.strictObject({
    scope: scope.default('reactions'),
    prompt_hash: fingerprint,
    dataset_hash: fingerprint,
    response: z.string().trim().min(1).max(100_000),
  }),
  annotations: readOnly,
}, ({ scope: selectionScope, prompt_hash, dataset_hash, response }) => {
  if (prompt_hash !== promptHash || dataset_hash !== datasetHash) {
    return unavailable('The prompt or catalogue version has changed. Export a fresh selection prompt.');
  }
  try {
    const allowed = new Set(poolFor(selectionScope).map(({ id }) => id));
    return selectionResult('supplied-response', validateSelection(response, allowed));
  } catch (error) {
    const message = error instanceof Error && !(error instanceof SyntaxError)
      ? error.message
      : 'Provide a valid selection response as JSON.';
    return unavailable(message);
  }
});

if (hostedPicker) registerHostedPicker(server);

await server.connect(new StdioServerTransport());
