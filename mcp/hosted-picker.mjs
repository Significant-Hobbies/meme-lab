import { z } from 'zod';

const origin = 'https://memes.significanthobbies.com';
const privacy = origin + '/privacy';
const responseLimit = 64 * 1024;
const annotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const slug = z.string().min(1).max(150).regex(/^[a-z0-9][a-z0-9_-]*$/);
const id = z.uuid();
const verdict = z.enum(['landed', 'missed']);
const candidate = z.object({
  id: slug,
  name: z.string().min(1).max(240),
  media_type: z.enum(['image', 'gif']),
  rank: z.number().int().min(1).max(5),
  score: z.number().int().min(0).max(100),
  fit_label: z.enum(['weak', 'plausible', 'strong', 'exact']),
  perspective: z.enum(['best_match', 'self', 'other', 'situation']),
  perspective_label: z.string().min(1).max(40),
});
const recommendation = z.object({
  request_id: id,
  decision: z.enum(['meme', 'none']),
  confidence: z.enum(['low', 'medium', 'high']),
  none_reason: z.string().max(600),
  candidates: z.array(candidate).max(5),
  feedback_enabled: z.boolean(),
  degraded: z.boolean().optional(),
  ranking_mode: z.string().regex(/^[a-z_]{1,40}$/).optional(),
}).refine(({ decision, confidence, none_reason, candidates }) => {
  if (decision === 'none') return confidence === 'low' && none_reason.trim() && candidates.length === 0;
  return candidates.length > 0 && !none_reason
    && candidates.every(({ rank }, index) => rank === index + 1)
    && new Set(candidates.map(({ id }) => id)).size === candidates.length;
});
const feedbackReceipt = z.object({ saved: z.literal(true), verdict });

class HostedPickerError extends Error {}
const failure = (message) => new HostedPickerError(message);
const errorResult = (message) => ({ isError: true, content: [{ type: 'text', text: message }] });
const result = (data) => ({ structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] });

async function postJson(fetchImpl, path, body, signal) {
  const response = await fetchImpl(origin + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(40_000)]) : AbortSignal.timeout(40_000),
  });
  if (!response.ok || response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json'
    || Number(response.headers.get('content-length')) > responseLimit || !response.body) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 429) throw failure('Meme Lab is rate limiting requests. Try again later.');
    if (response.status === 404 && path === '/api/feedback') throw failure('This recommendation is no longer available.');
    throw failure('The hosted Meme Lab response could not be accepted.');
  }

  let size = 0;
  const chunks = [];
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > responseLimit) {
        await reader.cancel().catch(() => {});
        throw failure('The hosted Meme Lab response exceeded its size limit.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
}

export function registerHostedPicker(server, fetchImpl = globalThis.fetch) {
  const feedbackCandidates = new Map();
  const submittingFeedback = new Set();
  let ranking = false;

  server.registerTool('meme_lab_rank_references_online', {
    description: 'Run the actual Meme Lab web picker. Use only when the user chooses hosted matching. The submitted comment is sent to Meme Lab and its configured AI service. Meme Lab keeps the comment and returned candidates for 30 days. Use local keyword selection when the comment should stay on this machine.',
    inputSchema: z.strictObject({ comment: z.string().trim().min(1).max(1000) }),
    annotations,
  }, async ({ comment }, { signal }) => {
    if (ranking) return errorResult('A hosted ranking request is already running.');
    if (signal?.aborted) return errorResult('The hosted ranking request was cancelled.');
    ranking = true;
    try {
      const parsed = recommendation.safeParse(await postJson(fetchImpl, '/api/recommend', { comment }, signal));
      if (!parsed.success) throw failure('The hosted Meme Lab response did not match the picker contract.');
      const { candidates, feedback_enabled, ...body } = parsed.data;
      const canGiveFeedback = feedback_enabled && body.decision === 'meme';
      if (canGiveFeedback) {
        feedbackCandidates.set(body.request_id, new Set(candidates.map(({ id }) => id)));
        if (feedbackCandidates.size > 64) feedbackCandidates.delete(feedbackCandidates.keys().next().value);
      }
      return result({
        ...body,
        feedback_enabled: canGiveFeedback,
        source: origin,
        privacy_url: privacy,
        candidates: candidates.map((item) => ({ ...item, reference_url: origin + '/memes/' + item.id })),
      });
    } catch (error) {
      return errorResult(error instanceof HostedPickerError
        ? error.message : 'Hosted matching did not return a usable result. The request was not retried.');
    } finally {
      ranking = false;
    }
  });

  server.registerTool('meme_lab_rate_online_match', {
    description: 'Send the user’s explicit landed or missed feedback to Meme Lab for a candidate returned by hosted matching in this connection session. This updates the feedback saved for that recommendation.',
    inputSchema: z.strictObject({ request_id: id, candidate_id: slug, verdict }),
    annotations,
  }, async (input, { signal }) => {
    if (!feedbackCandidates.get(input.request_id)?.has(input.candidate_id)) {
      return errorResult('Choose a feedback-enabled candidate returned in this MCP session.');
    }
    if (submittingFeedback.has(input.request_id)) return errorResult('Feedback is already being sent for this recommendation.');
    if (signal?.aborted) return errorResult('The feedback request was cancelled.');
    submittingFeedback.add(input.request_id);
    try {
      const parsed = feedbackReceipt.safeParse(await postJson(fetchImpl, '/api/feedback', input, signal));
      if (!parsed.success || parsed.data.verdict !== input.verdict) {
        throw failure('Meme Lab did not confirm saving this feedback.');
      }
      return result(parsed.data);
    } catch (error) {
      return errorResult(error instanceof HostedPickerError
        ? error.message : 'Meme Lab did not confirm saving this feedback. The request was not retried.');
    } finally {
      submittingFeedback.delete(input.request_id);
    }
  });
}
