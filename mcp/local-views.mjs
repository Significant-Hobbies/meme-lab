import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

const views = new Map([
  ['meme_lab_browse', {
    description: 'Explore catalogue filters, search references or look up one with provenance.',
    options: {
      filters: 'meme_lab_list_filters',
      search: 'meme_lab_search',
      reference: 'meme_lab_get_reference',
    },
  }],
  ['meme_lab_prepare_caption', {
    description: 'Prepare a caption layout or draft prompt without rendering.',
    options: {
      layout: 'meme_lab_prepare_caption_layout',
      draft: 'meme_lab_prepare_caption_draft',
    },
  }],
  ['meme_lab_select', {
    description: 'Select references locally, export a selection prompt or validate a supplied response.',
    options: {
      local: 'meme_lab_select_references_locally',
      prompt: 'meme_lab_export_selection_prompt',
      validate: 'meme_lab_validate_selection_response',
    },
  }],
]);

function groupedTools(tools) {
  const remaining = new Map(tools.map((tool) => [tool.name, tool]));
  const grouped = [];
  for (const [name, { description, options }] of views) {
    const properties = {};
    let dialect;
    for (const [key, target] of Object.entries(options)) {
      const tool = remaining.get(target);
      if (tool?.annotations?.readOnlyHint !== true || tool.annotations.openWorldHint !== false) {
        throw new Error('Only registered local reads can share a catalogue tool.');
      }
      const { $schema, ...nested } = tool.inputSchema;
      dialect ??= $schema;
      properties[key] = { ...nested, description: tool.description };
      remaining.delete(target);
    }
    grouped.push({
      name,
      description: description + ' Supply exactly one option with its arguments.',
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: {
        $schema: dialect, type: 'object', properties, minProperties: 1, maxProperties: 1, additionalProperties: false,
      },
    });
  }
  return [...grouped, ...remaining.values()];
}

// Keep SDK validation, cached calls and tool-specific result formats intact.
// Hosted selection and renderers have distinct permissions and stay separate.
export class CatalogueTransport extends StdioServerTransport {
  async start() {
    const receive = this.onmessage;
    if (!receive) throw new Error('Connect the catalogue transport through the MCP server.');
    this.onmessage = (message, extra) => {
      const { method, params, id } = message;
      const view = method === 'tools/call' && views.get(params?.name);
      if (!view || id === undefined) return receive(message, extra);
      const args = params.arguments;
      const entries = args && typeof args === 'object' && !Array.isArray(args) ? Object.entries(args) : [];
      const [key, input] = entries[0] ?? [];
      if (entries.length !== 1 || !Object.hasOwn(view.options, key)
        || !input || typeof input !== 'object' || Array.isArray(input)) {
        return this.send({
          jsonrpc: '2.0', id, error: { code: -32602, message: 'Supply one supported option with its arguments.' },
        }).catch((error) => this.onerror?.(error));
      }
      return receive({ ...message, params: { ...params, name: view.options[key], arguments: input } }, extra);
    };
    await super.start();
  }

  async send(message) {
    if (!Array.isArray(message.result?.tools)) return super.send(message);
    let tools;
    try {
      tools = groupedTools(message.result.tools);
    } catch {
      return super.send({
        jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'Invalid local catalogue.' },
      });
    }
    return super.send({ ...message, result: { ...message.result, tools } });
  }
}
