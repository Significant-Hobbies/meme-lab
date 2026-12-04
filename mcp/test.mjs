import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, rm, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { exportSelectionPrompt, lexicalSelect, validateRequest } from '../src/selector.mjs';
import { clipCaptions } from '../worker/src/clip-captions.mjs';
import { clipWriterOutput } from '../tests/fixtures/clip-writer-output.mjs';
import { planComposition } from '../worker/src/meme-composition.mjs';

const entrypoint = fileURLToPath(new URL('./index.mjs', import.meta.url));
const pngFixture = "iVBORw0KGgoAAAANSUhEUgAAAMgAAAB4CAYAAAC3kr3rAAABTUlEQVR4nO3ToREAIBDAMPYf7xeCBbhaEBHxNV0zs4G79ToAfmYQCAaBYBAIBoFgEAgGgWAQCAaBYBAIBoFgEAgGgWAQCAaBYBAIBoFgEAgGgWAQCAaBYBAIBoFgEAgGgWAQCAaBYBAIBoFgEAgGgWAQCAaBYBAIBoFgEAgGgWAQCAaBYBAIBoFgEAgGgWAQCAaBYBAIBoFgEAgGgWAQCAaBYBAIBoFgEAgGgWAQCAaBYBAIBoFgEAgGgWAQCAaBYBAIBoFgEAgGgWAQCAaBYBAIBoFgEAgGgWAQCAaBYBAIBoFgEAgGgWAQCAaBYBAIBoFgEAgGgWAQCAaBYBAIBoFgEAgGgWAQCAaBYBAIBoFgEAgGgWAQCAaBYBAIBoFgEAgGgWAQCAaBYBAIBoFgEAgGgWAQCAaBYBAIBoFgEAgGgWAQCAaBYBAIBoFwABE7K71WU6spAAAAAElFTkSuQmCC";

test('Meme Lab serves filtered pages, aliases and provenance over stdio', async (t) => {
  const client = new Client({ name: 'meme-lab-test', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [entrypoint], cwd: tmpdir(),
  }));

  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map(({ name }) => name).sort(), [
    'meme_lab_export_selection_prompt', 'meme_lab_get_reference', 'meme_lab_list_filters',
    'meme_lab_prepare_caption_draft', 'meme_lab_prepare_caption_layout', 'meme_lab_render_caption_clip', 'meme_lab_render_caption_png',
    'meme_lab_search', 'meme_lab_select_references_locally',
    'meme_lab_validate_selection_response',
  ]);
  const clipTool = tools.tools.find(({ name }) => name === 'meme_lab_render_caption_clip');
  assert.deepEqual(clipTool.annotations, {
    readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true,
  });
  assert(tools.tools.filter((tool) => tool !== clipTool).every(({ annotations }) =>
    annotations.readOnlyHint === true && annotations.openWorldHint === false,
  ));

  const invalidImage = await client.callTool({
    name: 'meme_lab_render_caption_png',
    arguments: {
      source_mime: 'image/png', source_base64: 'eHl6',
      layers: [{ id: 'caption', text: 'Local export', box: [0.1, 0.1, 0.8, 0.4] }],
    },
  });
  assert.equal(invalidImage.isError, true);
  assert.match(invalidImage.content[0].text, /valid image/);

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
    ['meme_lab_render_caption_clip', { id: 'drake-preference', caption: 'An image' }],
    ['meme_lab_render_caption_clip', { id: '../../private', caption: 'A clip' }],
    ['meme_lab_render_caption_clip', { id: 'clip-spring-small-delight', caption: 'a'.repeat(141) }],
    ['meme_lab_render_caption_clip', {
      id: 'clip-spring-small-delight', caption: 'A clip', source_url: 'https://example.com/clip.mp4',
    }],
  ]) {
    const toolResult = await client.callTool({ name, arguments: args });
    assert.equal(toolResult.isError, true);
  }
});

test('prepares and validates the same image and clip caption drafts as the web Studio', async (t) => {
  const client = new Client({ name: 'meme-lab-caption-test', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [entrypoint], cwd: tmpdir(),
  }));
  const call = (args) => client.callTool({ name: 'meme_lab_prepare_caption_draft', arguments: args });
  const imageInput = {
    id: 'drakeposting', comment: 'The tests passed when I changed nothing and ran them again.',
    tone: 'deadpan', audience: 'Developers', perspective: 'self',
  };
  const image = await call(imageInput);
  assert.equal(image.isError, undefined, image.content[0].text);
  assert.equal(image.structuredContent.reference.id, 'drake-preference');
  assert.equal(image.structuredContent.grounding, 'template');
  const imagePlan = planComposition({ ...imageInput, candidate_id: 'drake-preference' });
  assert.deepEqual(image.structuredContent.messages, [{ role: 'user', content: imagePlan.content }]);
  const imageCaption = await call({ ...imageInput, response: JSON.stringify({
    decision: 'compose', captions: [{ id: 'rejected', text: 'Debug the tests' }, { id: 'preferred', text: 'Up arrow, enter' }],
  }) });
  assert.equal(imageCaption.isError, undefined, imageCaption.content[0].text);
  assert.equal(imageCaption.structuredContent.draft.layers[1].text, 'Up arrow, enter');
  assert.deepEqual(imageCaption.structuredContent.draft.layers[1].box, imagePlan.profile.regions[1].box);

  const frameBytes = await readFile(new URL('../tests/fixtures/public-ux/frame.jpg', import.meta.url));
  const frames = [0.2, 0.7, 1.2].map(at_seconds => ({
    at_seconds, data_url: 'data:image/jpeg;base64,' + frameBytes.toString('base64'),
  }));
  const clipInput = { ...imageInput, id: 'clip-spring-small-delight', frames };
  const clip = await call(clipInput);
  assert.equal(clip.isError, undefined, clip.content[0].text);
  assert.equal(clip.structuredContent.grounding, 'visual');
  assert.equal(clip.content.slice(1).length, 3);
  assert(clip.content.slice(1).every(part => part.type === 'image' &&
    part.mimeType === 'image/jpeg' && part.data === frameBytes.toString('base64')));
  const catalogueOnly = await call({ ...clipInput, frames: undefined });
  assert.equal(catalogueOnly.structuredContent.grounding, 'catalogue');
  assert.match(catalogueOnly.structuredContent.messages[0].content, /do not claim to have watched/);

  const captions = ['Up arrow, enter. My finest fix.', 'Succeeded by repeating myself.', 'Six debugging steps. One key.'];
  const modelAnswer = clipWriterOutput(captions);
  const request = new Request('https://example.test/api/clips/captions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...clipInput, candidate_id: clipInput.id }),
  });
  const website = await clipCaptions(request, { FREE_AI: { fetch: async (request) => {
    const { messages } = await request.json();
    assert.deepEqual(clip.structuredContent.messages, [
      messages[0], { role: 'user', content: messages[1].content[0].text },
    ]);
    assert.deepEqual(messages[1].content.slice(1).map(part => part.image_url.url), frames.map(frame => frame.data_url));
    return Response.json({ model: 'fixture', choices: [{ message: { content: JSON.stringify(modelAnswer) } }] });
  } } });
  assert.equal(website.status, 200);
  assert.deepEqual((await website.json()).captions, captions);
  const clipDraft = await call({ ...clipInput, response: JSON.stringify(modelAnswer) });
  assert.deepEqual(clipDraft.structuredContent.draft, { decision: 'captions', captions });
  assert.equal(clipDraft.content.length, 1);

  const serious = await call({ ...clipInput, comment: 'My friend died and I need condolences.' });
  assert.equal(serious.structuredContent.draft.decision, 'none');
  assert.equal(serious.structuredContent.messages, undefined);
  const malformed = await call({ ...clipInput, response: 'missing JSON' });
  assert.equal(malformed.isError, true);
  const badFrames = await call({ ...clipInput, frames: frames.map(frame => ({ ...frame, at_seconds: 1 })) });
  assert.equal(badFrames.isError, true);
  assert.equal((await call({ ...imageInput, frames })).isError, true);
});

test('renders Studio layers at the original resolution through stdio', {
  skip: !process.env.MEME_LAB_TEST_CHROMIUM,
}, async (t) => {
  const client = new Client({ name: 'meme-lab-png-test', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [entrypoint], cwd: tmpdir(),
    env: { MEME_LAB_CHROMIUM_PATH: process.env.MEME_LAB_TEST_CHROMIUM },
  }));
  const source = {
    source_mime: 'image/png',
    source_base64: pngFixture,
    expected_aspect: 200 / 120,
    layers: [{ id: 'caption', text: 'Made locally', box: [0.1, 0.1, 0.8, 0.45], style: 'plain' }],
  };
  const render = (input) => client.callTool({ name: 'meme_lab_render_caption_png', arguments: input });
  const first = await render(source);
  assert.equal(first.isError, undefined);
  assert.deepEqual({ width: first.structuredContent.width, height: first.structuredContent.height },
    { width: 200, height: 120 });
  const image = first.content.find(part => part.type === 'image');
  assert.equal(image.mimeType, 'image/png');
  const png = Buffer.from(image.data, 'base64');
  assert.equal(png.readUInt32BE(16), 200);
  assert.equal(png.readUInt32BE(20), 120);
  assert.equal(png.length, first.structuredContent.bytes);
  const second = await render({ ...source, layers: [{ ...source.layers[0], text: 'Different words' }] });
  assert.notEqual(second.content.find(part => part.type === 'image').data, image.data);
  const aspect = await render({ ...source, expected_aspect: 1 });
  assert.equal(aspect.isError, true);
  assert.match(aspect.content[0].text, /aspect ratio/);
  assert(aspect.content.every(part => part.type !== 'image'));
});

test('exports a Studio reaction clip and its attribution through stdio', {
  skip: !process.env.MEME_LAB_TEST_CHROMIUM,
}, async (t) => {
  const client = new Client({ name: 'meme-lab-clip-test', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [entrypoint], cwd: tmpdir(),
    env: { MEME_LAB_CHROMIUM_PATH: process.env.MEME_LAB_TEST_CHROMIUM },
  }));
  const input = { id: 'clip-spring-small-delight', caption: 'Finally, a quiet afternoon', position: 'bottom' };
  const first = client.callTool({ name: 'meme_lab_render_caption_clip', arguments: input });
  const overlapping = client.callTool({ name: 'meme_lab_render_caption_clip', arguments: input });
  const response = await first;
  assert.equal(response.isError, undefined, response.content[0].text);
  const { output, reference, position } = response.structuredContent;
  const path = fileURLToPath(output.uri);
  t.after(() => rm(dirname(path), { recursive: true, force: true }));
  const busy = await overlapping;
  assert.equal(busy.isError, true);
  assert.match(busy.content[0].text, /Studio export is already running/);
  assert.equal(position, 'bottom');
  assert.equal(reference.id, input.id);
  assert.equal(reference.rights.state, 'established');
  assert.match(reference.rights.attribution, /Spring/i);
  assert.equal(output.width, 1920);
  assert(output.height > 804);
  assert(output.source_duration_seconds > 3 && output.source_duration_seconds < 4);
  assert.deepEqual(response.content[1], {
    type: 'resource_link', name: output.name, uri: output.uri, mimeType: output.mime_type, size: output.bytes,
  });
  const bytes = await readFile(path);
  assert.equal(bytes.length, output.bytes);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), output.sha256);
  if (output.mime_type === 'video/mp4') {
    assert.equal(bytes.toString('ascii', 4, 8), 'ftyp');
  } else {
    assert.equal(output.mime_type, 'video/webm');
    assert.deepEqual([...bytes.subarray(0, 4)], [26, 69, 223, 163]);
  }
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600);
});
