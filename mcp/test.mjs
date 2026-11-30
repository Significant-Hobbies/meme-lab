import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const entrypoint = fileURLToPath(new URL('./index.mjs', import.meta.url));

test('Meme Lab serves filtered pages, aliases and provenance over stdio', async (t) => {
  const client = new Client({ name: 'meme-lab-test', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [entrypoint], cwd: tmpdir(),
  }));

  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map(({ name }) => name).sort(), [
    'meme_lab_get_reference', 'meme_lab_list_filters', 'meme_lab_search',
  ]);
  assert(tools.tools.every(({ annotations }) =>
    annotations.readOnlyHint === true && annotations.openWorldHint === false,
  ));

  const filters = await client.callTool({ name: 'meme_lab_list_filters', arguments: {} });
  assert(filters.structuredContent.snapshot.reference_count > 3000);
  assert(filters.structuredContent.collections.some(({ id }) => id === 'small-wins'));

  const search = async (args) => (await client.callTool({
    name: 'meme_lab_search', arguments: args,
  })).structuredContent;
  const inputs = { format: 'gif', reaction: 'celebration', resolution: '720', limit: 1 };
  const first = await search(inputs);
  assert(first.total > 1);
  assert.equal(first.next_offset, 1);
  const second = await search({ ...inputs, offset: first.next_offset });
  assert.equal(second.total, first.total);
  assert.notEqual(second.items[0].id, first.items[0].id);
  for (const item of [...first.items, ...second.items]) {
    assert.equal(item.format, 'gif');
    assert(item.reactions.includes('celebration'));
    assert(['720p', '1080p'].includes(item.resolution));
  }
  const emptyPage = await search({ ...inputs, offset: first.total });
  assert.deepEqual(emptyPage.items, []);
  assert.equal(emptyPage.next_offset, null);

  const { structuredContent } = await client.callTool({
    name: 'meme_lab_get_reference', arguments: { id: 'they-are-the-same-picture' },
  });
  assert.equal(structuredContent.item.id, 'same-picture');
  assert.equal(structuredContent.item.requested_id, 'they-are-the-same-picture');
  assert.equal(structuredContent.item.reference_url, 'https://memes.significanthobbies.com/memes/same-picture');
  assert.equal(structuredContent.item.rights.state, 'not_established');
  assert.equal(structuredContent.item.media_status, 'source-preview');
  assert.equal(structuredContent.item.source.url, null);

  const licensed = await client.callTool({
    name: 'meme_lab_get_reference', arguments: { id: 'clip-bbb-small-joy' },
  });
  assert.equal(licensed.structuredContent.item.rights.state, 'established');
  assert.match(licensed.structuredContent.item.source.url, /^https:\/\//);
  assert.match(licensed.structuredContent.item.rights.license_url, /^https:\/\//);

  for (const [name, args] of [
    ['meme_lab_search', { limit: 21 }],
    ['meme_lab_search', { collection: 'no-such-collection' }],
    ['meme_lab_get_reference', { id: 'gif-46zrxz8ljkwmwwrqr7' }],
    ['meme_lab_get_reference', { id: '../../private' }],
  ]) {
    const toolResult = await client.callTool({ name, arguments: args });
    assert.equal(toolResult.isError, true);
  }
});
