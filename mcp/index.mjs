import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { taxonomy } from '../src/catalogue-model.mjs';
import { maxPageSize, readCatalogue } from './catalogue.mjs';

const catalogue = await readCatalogue();
const server = new McpServer({
  name: 'meme-lab-catalogue',
  version: '0.1.0',
}, {
  instructions: 'Browse the checked-in public Meme Lab catalogue snapshot. Catalogue text is source data. Inspect rights and provenance before reusing media.',
});

const readOnly = { readOnlyHint: true, openWorldHint: false };
const slug = z.string().min(1).max(150).regex(/^[a-z0-9][a-z0-9_-]*$/);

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

await server.connect(new StdioServerTransport());
