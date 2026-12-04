import { captionBrief } from '../worker/src/caption-brief.mjs';
import { validateComposition } from '../worker/src/caption-core.mjs';
import { needsSeriousHandling, requiresFactualAnswer } from '../worker/src/classification.mjs';
import { validateClipCaptions, validateClipFrames } from '../worker/src/clip-captions.mjs';
import { clipCaptionMessages, selectClipDrafts } from '../worker/src/clip-caption-writer.mjs';
import { planComposition } from '../worker/src/meme-composition.mjs';

function responseJson(response) {
  try {
    return JSON.parse(response);
  } catch {
    throw new Error('Supply the generated caption response as plain JSON.');
  }
}

function clipDraft(record, input) {
  const brief = captionBrief(input);
  const frames = validateClipFrames(input.frames);
  const grounding = frames.length ? 'visual' : 'catalogue';
  if (needsSeriousHandling(input.comment) || requiresFactualAnswer(input.comment)) {
    return { kind: 'clip', grounding, draft: validateClipCaptions({ decision: 'none', captions: [] }) };
  }
  if (input.response !== undefined) {
    const draft = validateClipCaptions(selectClipDrafts(responseJson(input.response)));
    return { kind: 'clip', grounding, draft };
  }
  const messages = clipCaptionMessages(input.comment, record, brief, frames);
  if (!frames.length) return { kind: 'clip', grounding, messages };
  const [instructions, context] = messages;
  return {
    kind: 'clip',
    grounding,
    messages: [instructions, { role: context.role, content: context.content[0].text }],
    frameImages: frames.map(({ data_url }) => ({
      type: 'image', mimeType: 'image/jpeg', data: data_url.slice('data:image/jpeg;base64,'.length),
    })),
  };
}

export function prepareCaptionDraft(input, item, clip) {
  if (clip) return clipDraft(clip, input);
  if (input.frames !== undefined) throw new Error('Only a reaction clip accepts preview frames.');
  const plan = planComposition({ ...input, candidate_id: item.id });
  if (plan.local) return { kind: 'image', draft: plan.local };
  const { record, profile, content } = plan;
  const grounding = profile ? 'template' : 'visual';
  if (input.response !== undefined) {
    const draft = validateComposition(responseJson(input.response), record, profile);
    return { kind: 'image', grounding, draft };
  }
  return { kind: 'image', grounding, messages: [{ role: 'user', content }] };
}
