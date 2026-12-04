import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { exportSelectionPrompt, lexicalSelect, validateRequest } from '../src/selector.mjs';

const entrypoint = fileURLToPath(new URL('./index.mjs', import.meta.url));

test('Meme Lab serves filtered pages, aliases and provenance over stdio', async (t) => {
  const client = new Client({ name: 'meme-lab-test', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [entrypoint], cwd: tmpdir(),
  }));

  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map(({ name }) => name).sort(), [
    'meme_lab_export_selection_prompt', 'meme_lab_get_reference', 'meme_lab_list_filters',
    'meme_lab_prepare_caption_layout', 'meme_lab_search', 'meme_lab_select_references_locally',
    'meme_lab_validate_selection_response',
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

  const inspection = await client.callTool({
    name: 'meme_lab_prepare_caption_layout', arguments: { id: 'drakeposting' },
  });
  assert.equal(inspection.structuredContent.reference.id, 'drake-preference');
  assert.equal(inspection.structuredContent.reference.requested_id, 'drakeposting');
  assert.equal(inspection.structuredContent.reference.rights.state, 'not_established');
  assert.deepEqual(
    inspection.structuredContent.template.regions.map(({ id }) => id),
    ['rejected', 'preferred'],
  );

  const prepared = await client.callTool({
    name: 'meme_lab_prepare_caption_layout',
    arguments: {
      id: 'grus-plan',
      captions: [
        { id: 'goal', text: 'Read before bed' },
        { id: 'plan', text: 'Put the book by my pillow' },
        { id: 'backfire', text: 'Fall asleep first' },
      ],
    },
  });
  const draft = prepared.structuredContent.draft;
  assert.equal(draft.placement, 'template');
  assert.equal(draft.candidate_id, 'grus-plan');
  assert.equal(draft.layers.find(({ id }) => id === 'realization').text, 'Fall asleep first');
  assert.deepEqual(draft.layers[0].box, [0.285, 0.11, 0.185, 0.34]);

  const promptArgs = {
    context: 'The queue is still here after three weeks.',
    representation: 'minimal',
    style: 'dry',
    recent_ids: ['waiting-skeleton', 'waiting-skeleton'],
  };
  const prompt = await client.callTool({ name: 'meme_lab_export_selection_prompt', arguments: promptArgs });
  assert.equal(prompt.isError ?? false, false);
  assert.deepEqual(prompt.structuredContent, exportSelectionPrompt(promptArgs));
  assert.deepEqual(JSON.parse(prompt.content[0].text), prompt.structuredContent);
  assert.equal(prompt.structuredContent.schema.properties.candidates.items.properties.id.enum.length, 30);

  const localArgs = { context: 'Waiting skeleton, still stuck in a long queue.' };
  const local = await client.callTool({ name: 'meme_lab_select_references_locally', arguments: localArgs });
  const localResult = local.structuredContent;
  assert.equal(localResult.method, 'lexical-baseline');
  assert.deepEqual(localResult.selection, lexicalSelect(validateRequest(localArgs)));
  const waiting = localResult.references.find(({ candidate_id }) => candidate_id === 'waiting-skeleton');
  assert.equal(waiting.reference.rights.state, 'not_established');

  const { prompt_hash, dataset_hash } = prompt.structuredContent;
  const input = { prompt_hash, dataset_hash };
  const selected = {
    decision: 'meme',
    situation: 'A long wait.',
    intent: 'Acknowledge the delay with humour.',
    target: 'The queue.',
    candidates: [{ id: 'waiting-skeleton', reason: 'It depicts an absurdly long wait.' }],
    none_reason: '',
  };
  const supplied = await client.callTool({
    name: 'meme_lab_validate_selection_response',
    arguments: { ...input, response: '```json\n' + JSON.stringify(selected) + '\n```' },
  });
  assert.equal(supplied.isError ?? false, false);
  assert.equal(supplied.structuredContent.method, 'supplied-response');
  assert.deepEqual(supplied.structuredContent.selection, selected);
  assert.equal(supplied.structuredContent.references[0].availability, 'active');
  assert.equal(supplied.structuredContent.references[0].reference.rights.state, 'not_established');
  assert.deepEqual(JSON.parse(supplied.content[0].text), supplied.structuredContent);

  const abstention = await client.callTool({
    name: 'meme_lab_validate_selection_response',
    arguments: {
      ...input,
      response: JSON.stringify({
        ...selected, decision: 'none', candidates: [], none_reason: 'A direct reply would be more useful.',
      }),
    },
  });
  assert.equal(abstention.structuredContent.selection.decision, 'none');
  assert.deepEqual(abstention.structuredContent.references, []);

  for (const [name, args] of [
    ['meme_lab_export_selection_prompt', { context: ' ' }],
    ['meme_lab_export_selection_prompt', { context: 'x'.repeat(6001) }],
    ['meme_lab_export_selection_prompt', { context: 'A delayed queue.', recent_ids: ['invented-reference'] }],
    ['meme_lab_select_references_locally', { context: ' ' }],
    ['meme_lab_validate_selection_response', { ...input, response: '{ broken JSON' }],
    ['meme_lab_validate_selection_response', { ...input, dataset_hash: '0'.repeat(64), response: JSON.stringify(selected) }],
    ['meme_lab_validate_selection_response', {
      ...input,
      response: JSON.stringify({ ...selected, candidates: [{ ...selected.candidates[0], id: 'drake-preference' }] }),
    }],
    ['meme_lab_validate_selection_response', {
      ...input,
      response: JSON.stringify({ ...selected, candidates: [selected.candidates[0], selected.candidates[0]] }),
    }],
    ['meme_lab_prepare_caption_layout', { id: 'same-picture' }],
    ['meme_lab_prepare_caption_layout', {
      id: 'drake-preference',
      captions: [{ id: 'rejected', text: 'x'.repeat(65) }, { id: 'preferred', text: 'Short' }],
    }],
    ['meme_lab_search', { limit: 21 }],
    ['meme_lab_search', { collection: 'no-such-collection' }],
    ['meme_lab_get_reference', { id: 'gif-46zrxz8ljkwmwwrqr7' }],
    ['meme_lab_get_reference', { id: '../../private' }],
  ]) {
    const toolResult = await client.callTool({ name, arguments: args });
    assert.equal(toolResult.isError, true);
  }
});
