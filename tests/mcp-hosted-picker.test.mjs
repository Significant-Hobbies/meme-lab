import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerHostedPicker } from '../mcp/hosted-picker.mjs';
import worker from '../worker/src/index.mjs';

const origin = 'https://memes.significanthobbies.com';
const rank = 'meme_lab_rank_references_online';
const feedback = 'meme_lab_rate_online_match';
const fixtureId = '00000000-0000-4000-8000-000000000001';
const sample = 'We have been waiting for the approval for months.';

function toolSession(fetchImpl) {
  const registry = new Map();
  registerHostedPicker({ registerTool: (name, options, handler) => registry.set(name, { options, handler }) }, fetchImpl);
  const call = (name, input, context = {}) => {
    const entry = registry.get(name);
    return entry.handler(entry.options.inputSchema.parse(input), context);
  };
  return { call, registry };
}

function workerFixture() {
  const records = new Map();
  const ratings = new Map();
  const budget = {
    idFromName: (name) => name,
    get: () => ({ fetch: async (url, options) => {
      const request = JSON.parse(options.body);
      const vector = url.endsWith('try-debit-vectorize');
      const used = vector ? request.dimensions : request.neurons;
      return Response.json({
        allowed: true, used, remaining: (vector ? 45_000_000 : 9500) - used, retryAfter: 0, baselineVerified: true,
        [vector ? 'monthKey' : 'dayKey']: new Date().toISOString().slice(0, vector ? 7 : 10),
      });
    }}),
  };
  const env = {
    NEURON_BUDGET: budget,
    FREE_AI: { run: async () => ({ data: [[1, 0, 0]] }) },
    MEME_INDEX: { query: async () => ({ matches: [{ id: 'fixture', metadata: { catalogue_id: 'waiting-skeleton' }, score: .92 }] }) },
    CLASSIFIER_FETCH: async (_url, options) => {
      const { labels, inputs } = JSON.parse(options.body);
      if (inputs) return Response.json({ results: inputs.map(() => ({
        label: labels[4], scores: Object.fromEntries(labels.map((label, index) => [label, index === 4 ? 1 : 0])),
      })) });
      throw new Error('Fixture only supports ordinal ranking.');
    },
    ASSETS: { fetch: async () => new Response('') },
    DB: { prepare: (sql) => ({ bind: (...values) => ({
      first: async () => records.has(values[0]) ? { id: values[0] } : null,
      run: async () => {
        if (sql.includes('INSERT INTO recommendations')) records.set(values[0], values);
        else if (sql.includes('INSERT INTO feedback')) ratings.set(values[1], values.slice(2, 4));
        else throw new Error('Unexpected fixture query');
        return { success: true };
      },
    }) }) },
  };
  const requests = [];
  const replies = [];
  const fetchImpl = async (url, options) => {
    assert.equal(new URL(url).origin, origin);
    assert.equal(options.redirect, 'error');
    assert.equal(options.method, 'POST');
    assert.equal(Object.hasOwn(options.headers, 'Authorization'), false);
    assert.equal(Object.hasOwn(options.headers, 'Origin'), false);
    assert.equal(Object.hasOwn(options.headers, 'Cookie'), false);
    requests.push({ url, body: JSON.parse(options.body) });
    const response = await worker.fetch(new Request(url, options), env);
    replies.push(await response.clone().json());
    return response;
  };
  return { requests, replies, records, ratings, fetchImpl };
}

test('hosted MCP preserves the actual Worker winner, ranking and feedback scope without contacting providers', async () => {
  const fixture = workerFixture();
  const { call, registry } = toolSession(fixture.fetchImpl);
  assert.equal(registry.get(rank).options.annotations.readOnlyHint, false);
  assert.match(registry.get(rank).options.description, /30 days/);
  const output = await call(rank, { comment: '  ' + sample + '  ' });
  assert.equal(output.isError, undefined, JSON.stringify(output));
  const observed = output.structuredContent;
  const browser = fixture.replies[0];
  assert.deepEqual(fixture.requests[0], { url: origin + '/api/recommend', body: { comment: sample } });
  assert.equal(observed.decision, 'meme');
  assert.equal(observed.privacy_url, origin + '/privacy');
  assert.equal(observed.feedback_enabled, true);
  assert.equal(observed.request_id, browser.request_id);
  assert.equal(observed.candidates[0].id, 'waiting-skeleton');
  assert.deepEqual(observed.candidates.map(({ id, rank, score, fit_label, perspective }) => (
    { id, rank, score, fit_label, perspective }
  )), browser.candidates.map(({ id, rank, score, fit_label, perspective }) => (
    { id, rank, score, fit_label, perspective }
  )));
  assert.equal(observed.candidates[0].reference_url, origin + '/memes/waiting-skeleton');
  assert(!JSON.stringify(output).includes(sample));
  const saved = fixture.records.get(observed.request_id);
  assert.equal(saved[1], sample);
  assert.equal(Date.parse(saved[6]) - Date.parse(saved[5]), 30 * 24 * 60 * 60 * 1000);

  const input = { request_id: observed.request_id, candidate_id: 'waiting-skeleton', verdict: 'landed' };
  assert.equal((await toolSession(fixture.fetchImpl).call(feedback, input)).isError, true);
  assert.equal((await call(feedback, { ...input, candidate_id: 'different-reference' })).isError, true);
  assert.equal(fixture.requests.length, 1);
  assert.deepEqual((await call(feedback, input)).structuredContent, { saved: true, verdict: 'landed' });
  assert.deepEqual(fixture.ratings.get(observed.request_id), ['landed', 'waiting-skeleton']);
  assert.equal(fixture.requests.length, 2);
});

test('preserves a normal abstention but does not let it be rated as a returned meme', async () => {
  let requests = 0;
  const { call } = toolSession(async () => {
    requests++;
    return Response.json({
      request_id: fixtureId, decision: 'none', confidence: 'low',
      none_reason: 'This calls for a serious response, not a meme.', candidates: [],
      feedback_enabled: true, degraded: true,
    });
  });
  const outcome = (await call(rank, { comment: sample })).structuredContent;
  assert.deepEqual({ result: outcome.decision, degraded: outcome.degraded, feedback: outcome.feedback_enabled },
    { result: 'none', degraded: true, feedback: false });
  assert.equal((await call(feedback, { request_id: fixtureId, candidate_id: 'waiting-skeleton', verdict: 'missed' })).isError, true);
  assert.equal(requests, 1);
});

test('refuses oversized or malformed upstream data and never retries or echoes an error body', async () => {
  let cancelled = false;
  const oversized = new Response(new ReadableStream({
    pull: (controller) => controller.enqueue(new Uint8Array(65 * 1024)),
    cancel: () => { cancelled = true; },
  }), { headers: { 'Content-Type': 'application/json' } });
  for (const response of [
    oversized,
    new Response('SYNTHETIC_PRIVATE_ERROR', { status: 429 }),
    Response.json({ request_id: fixtureId, candidates: [], echoed_comment: 'SYNTHETIC_PRIVATE_ERROR' }),
  ]) {
    let requests = 0;
    const { call } = toolSession(async () => { requests++; return response; });
    const output = await call(rank, { comment: sample });
    assert.equal(output.isError, true);
    assert(!JSON.stringify(output).includes('SYNTHETIC_PRIVATE_ERROR'));
    assert.equal(requests, 1);
  }
  assert.equal(cancelled, true);
});

test('blocks overlapping ranking and does not call the service for already-cancelled requests', async () => {
  let requests = 0;
  let release;
  const waiting = new Promise((resolve) => { release = resolve; });
  const { call } = toolSession(async () => { requests++; return waiting; });
  const signal = new AbortController();
  signal.abort();
  assert.equal((await call(rank, { comment: sample }, { signal: signal.signal })).isError, true);
  assert.equal(requests, 0);
  const pending = call(rank, { comment: sample });
  assert.equal((await call(rank, { comment: sample })).isError, true);
  release(new Response('', { status: 503 }));
  assert.equal((await pending).isError, true);
  assert.equal(requests, 1);
});

test('hosted picker accepts JSON media types regardless of case or parameter spacing', async () => {
  const fixture = workerFixture();
  const { call } = toolSession(async (...args) => {
    const response = await fixture.fetchImpl(...args);
    response.headers.set('content-type', 'Application/JSON ; charset=utf-8');
    return response;
  });
  assert.equal((await call(rank, { comment: sample })).structuredContent?.decision, 'meme');
});
