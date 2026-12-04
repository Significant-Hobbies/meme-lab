import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { clipMedia } from '../worker/src/clip-captions.mjs';
import { evaluateLocalClip } from './local-chrome.mjs';

const origin = 'https://memes.significanthobbies.com';
const rendererUrl = new URL('../worker/public/clip-export.js', import.meta.url);
const maxOutputBytes = 40_000_000;
const maxEncodedLength = Math.ceil(maxOutputBytes / 3) * 4;
const mimeTypes = new Map([['mp4', 'video/mp4'], ['webm', 'video/webm']]);
const webmSignature = Buffer.from([26, 69, 223, 163]);

async function readClip(record, signal) {
  const media = new URL('/api/clips/media/' + encodeURIComponent(record.id), origin);
  if (record.media_revision) media.searchParams.set('v', record.media_revision);
  const response = await clipMedia(record.id, async (source, options) => {
    if (!source.startsWith('/assets/clips/')) return fetch(media, options);
    const bytes = await readFile(new URL('../worker/public' + source, import.meta.url), {
      signal: options.signal,
    });
    return new Response(bytes, {
      headers: { 'content-type': 'video/mp4', 'content-length': String(bytes.length) },
    });
  }, signal);
  if (!response.ok) throw new Error('This clip could not be loaded. Try again or choose another reaction.');
  return { mime: response.headers.get('content-type'), bytes: Buffer.from(await response.arrayBuffer()) };
}

function renderDocument(input, media, renderer) {
  const settings = Buffer.from(JSON.stringify(input)).toString('base64');
  return `<!doctype html><html lang="en"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; media-src data:; script-src 'unsafe-inline'">
<body><video muted playsinline preload="auto"></video><canvas></canvas>
<script type="module">
${renderer}
const settings = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob("${settings}"), c => c.charCodeAt(0))));
const video = document.querySelector('video');
const canvas = document.querySelector('canvas');
globalThis.memeLabClip = (async () => {
  try {
    const loaded = videoEvent(video, 'loadeddata');
    video.src = "data:${media.mime};base64,${media.bytes.toString('base64')}";
    await loaded;
    const { duration, videoWidth, videoHeight } = video;
    if (!Number.isFinite(duration) || duration <= 0 || duration > 30 ||
        !videoWidth || !videoHeight || videoWidth > 4096 || videoHeight > 4096 ||
        videoWidth * videoHeight > 12_000_000) {
      return { problem: 'dimensions' };
    }
    const { caption, position, attribution, fps, preserveCadence } = settings;
    const { blob, extension } = await recordClip(video, canvas,
      () => paintClip(canvas, video, caption, position, { attribution }),
      { fps, preserveCadence });
    if (blob.size > ${maxOutputBytes}) return { problem: 'size' };
    const data = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.addEventListener('load', () => resolve(reader.result.split(',')[1]), { once: true });
      reader.addEventListener('error', reject, { once: true });
      reader.readAsDataURL(blob);
    });
    return { data, extension, width: canvas.width, height: canvas.height, duration };
  } catch {
    return { problem: 'render' };
  }
})();
</script></body></html>`;
}

const errors = {
  dimensions: 'Choose a clip up to 30 seconds, 4096 pixels per side, and 12 million pixels.',
  size: 'The exported video exceeds the 40 MB limit.',
  render: 'Chrome could not decode or export this clip.',
};

function videoBytes(result) {
  if (result.problem) throw new Error(errors[result.problem] ?? errors.render);
  if (!mimeTypes.has(result.extension) || typeof result.data !== 'string' ||
      result.data.length > maxEncodedLength || !Number.isInteger(result.width) ||
      !Number.isInteger(result.height) || result.width <= 0 || result.height <= 0 ||
      !Number.isFinite(result.duration) || result.duration <= 0 || result.duration > 30) {
    throw new Error('Chrome did not return a valid video.');
  }
  const bytes = Buffer.from(result.data, 'base64');
  const hasSignature = result.extension === 'mp4'
    ? bytes.toString('ascii', 4, 8) === 'ftyp'
    : bytes.subarray(0, 4).equals(webmSignature);
  if (!hasSignature || bytes.length < 100 || bytes.length > maxOutputBytes) {
    throw new Error('Chrome did not return a valid video.');
  }
  return bytes;
}

export async function renderCaptionClip(record, { caption, position }, { signal } = {}) {
  const [media, renderer] = await Promise.all([readClip(record, signal), readFile(rendererUrl, 'utf8')]);
  const workingDirectory = await mkdtemp(join(tmpdir(), 'meme-lab-video-render-'));
  let rendered;
  try {
    const page = join(workingDirectory, 'render.html');
    const preserveCadence = record.media_status === 'approved' &&
      record.media_url.startsWith('/assets/clips/') && Boolean(record.provenance?.source_movie_sha256);
    await writeFile(page, renderDocument({
      caption, position, attribution: record.attribution ?? '',
      fps: record.video_evidence?.fps ?? 30, preserveCadence,
    }, media, renderer), { mode: 0o600, signal });
    rendered = await evaluateLocalClip(page, workingDirectory, { signal });
  } finally {
    await rm(workingDirectory, { recursive: true, force: true, maxRetries: 3 });
  }

  const bytes = videoBytes(rendered);
  signal?.throwIfAborted();
  const directory = await mkdtemp(join(tmpdir(), 'meme-lab-export-'));
  const name = record.id + '-captioned.' + rendered.extension;
  const file = join(directory, name);
  try {
    await writeFile(file, bytes, { mode: 0o600, flag: 'wx', signal });
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  return {
    uri: pathToFileURL(file).href,
    name,
    mime_type: mimeTypes.get(rendered.extension),
    width: rendered.width,
    height: rendered.height,
    source_duration_seconds: rendered.duration,
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}
