import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import { localChromeArguments, localChromeCandidates, localChromeEnvironment } from './local-chrome.mjs';

const run = promisify(execFile);
const maxInputBytes = 4_000_000;
export const maxGalleryImageBytes = 6 * 1024 * 1024;
export const rasterMimeTypes = ['image/png', 'image/jpeg', 'image/webp'];
const maxOutputBytes = 8_000_000;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const rendererUrl = new URL('../worker/public/meme-renderer.js', import.meta.url);

const fraction = z.number().min(0).max(1);
const box = z.tuple([fraction, fraction, z.number().min(0.08).max(1), z.number().min(0.04).max(1)])
  .refine(([x, y, width, height]) => x + width <= 1.000000001 && y + height <= 1.000000001,
    'The caption box must stay inside the image.');
const layer = z.strictObject({
  id: z.string().min(1).max(80).regex(/^[a-zA-Z0-9_-]+$/),
  label: z.string().max(160).optional(),
  role: z.string().max(300).optional(),
  text: z.string().trim().min(1).max(280),
  box,
  style: z.enum(['plain', 'outlined']).default('outlined'),
  rotation: z.number().min(-20).max(20).default(0),
  fontSize: z.number().min(10).max(240).optional(),
});

export const renderPngInput = z.strictObject({
  reference_id: z.string().max(150).regex(/^[a-z0-9][a-z0-9_-]*$/).optional(),
  source_mime: z.enum(rasterMimeTypes).optional(),
  source_base64: z.string().min(4).max(4 * Math.ceil(maxInputBytes / 3)).optional(),
  layers: z.array(layer).min(1).max(8).refine(items =>
    new Set(items.map(item => item.id)).size === items.length, 'Caption IDs must be unique.'),
  expected_aspect: z.number().positive().nullable().optional(),
}).refine(({ reference_id, source_mime, source_base64 }) =>
  reference_id ? source_mime === undefined && source_base64 === undefined
    : source_mime !== undefined && source_base64 !== undefined,
  'Provide either a gallery reference ID or both source_mime and source_base64.');

function pngSize(bytes) {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(pngSignature) ||
      bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function jpegSize(bytes) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  for (let offset = 2; offset + 3 < bytes.length;) {
    if (bytes[offset++] !== 0xff) return null;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) return null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) return null;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return length >= 8 ? { width: bytes.readUInt16BE(offset + 5), height: bytes.readUInt16BE(offset + 3) } : null;
    }
    offset += length;
  }
  return null;
}

function webpSize(bytes) {
  if (bytes.length < 26 || bytes.toString('ascii', 0, 4) !== 'RIFF' ||
      bytes.readUInt32LE(4) + 8 !== bytes.length || bytes.toString('ascii', 8, 12) !== 'WEBP') return null;
  const type = bytes.toString('ascii', 12, 16);
  const length = bytes.readUInt32LE(16);
  if (20 + length + (length % 2) > bytes.length) return null;
  if (type === 'VP8X' && length === 10 && (bytes[20] & 2) === 0) {
    return { width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 };
  }
  if (type === 'VP8L' && length >= 5 && bytes[20] === 0x2f) {
    const dimensions = bytes.readUInt32LE(21);
    if (dimensions >>> 29) return null;
    return { width: (dimensions & 0x3fff) + 1, height: ((dimensions >>> 14) & 0x3fff) + 1 };
  }
  if (type === 'VP8 ' && length >= 10 && (bytes[20] & 1) === 0 &&
      bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
    return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
  }
  return null;
}

const sourceDimensions = {
  'image/png': pngSize,
  'image/jpeg': jpegSize,
  'image/webp': webpSize,
};

function allowedSize(size) {
  return size && size.width > 0 && size.height > 0 && size.width <= 4096 &&
    size.height <= 4096 && size.width * size.height <= 12_000_000;
}

function renderDocument(input, renderer) {
  const layout = Buffer.from(JSON.stringify({ layers: input.layers, aspect: input.expected_aspect })).toString('base64');
  return `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; script-src 'unsafe-inline'">
<body><img id="source" src="data:${input.source_mime};base64,${input.source_base64}">
<script type="module">
${renderer}
const layout=JSON.parse(new TextDecoder().decode(Uint8Array.from(atob("${layout}"), c=>c.charCodeAt(0))));
const finish=value=>{
  const result=document.createElement('pre');
  result.id='meme-lab-png-result';
  result.textContent=JSON.stringify(value);
  document.body.replaceChildren(result);
};
window.addEventListener('load',()=>{
  const image=document.getElementById('source');
  const width=image.naturalWidth,height=image.naturalHeight;
  if(!width||!height||width>4096||height>4096||width*height>12000000){finish({problem:'image'});return;}
  if(layout.aspect&&Math.abs(width/height-layout.aspect)>.02){finish({problem:'aspect'});return;}
  const canvas=document.createElement('canvas');
  canvas.width=width;canvas.height=height;
  try {
    const {failed}=renderMeme(canvas,image,layout.layers);
    if(failed.length){finish({problem:'layers',failed});return;}
    const url=canvas.toDataURL('image/png');
    const base64=url.slice('data:image/png;base64,'.length);
    if(!base64||base64.length>${4 * Math.ceil(maxOutputBytes / 3)}){finish({problem:'size'});return;}
    finish({base64,width,height});
  } catch {finish({problem:'render'});}
},{once:true});
</script></body>`;
}

const errors = {
  image: 'Chrome could not read the supplied image.',
  aspect: 'The image aspect ratio does not match this Studio layout.',
  size: 'The PNG exceeds the 8 MB response limit.',
  render: 'Chrome could not render this layout.',
};

async function runChrome(page, directory) {
  const args = [...localChromeArguments(directory), '--dump-dom', pathToFileURL(page).href];
  const env = localChromeEnvironment(directory);
  for (const browser of localChromeCandidates()) {
    try {
      return (await run(browser, args, { cwd: directory, env, timeout: 15_000, maxBuffer: 12_000_000 })).stdout;
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('Chrome did not finish the local PNG export.');
    }
  }
  throw new Error('Chrome or Chromium is required to render. Set MEME_LAB_CHROMIUM_PATH to its executable.');
}

export async function renderCaptionPng(input, { byteLimit = maxInputBytes } = {}) {
  if (!rasterMimeTypes.includes(input.source_mime)) throw new Error('Supply a PNG, JPEG, or WebP.');
  const bytes = Buffer.from(input.source_base64, 'base64');
  if (bytes.length > byteLimit || bytes.toString('base64') !== input.source_base64) {
    throw new Error('Supply a base64 image within the source size limit.');
  }
  const size = sourceDimensions[input.source_mime](bytes);
  if (!allowedSize(size)) throw new Error('Supply a valid image up to 4096 pixels per side and 12 million pixels.');

  const directory = await mkdtemp(join(tmpdir(), 'meme-lab-render-'));
  try {
    const page = join(directory, 'render.html');
    const renderer = await readFile(rendererUrl, 'utf8');
    await writeFile(page, renderDocument(input, renderer), { mode: 0o600 });
    const html = await runChrome(page, directory);
    const json = /<pre id="meme-lab-png-result">([^<]+)<\/pre>/.exec(html)?.[1];
    if (!json) throw new Error('Chrome did not return a PNG.');
    const received = JSON.parse(json);
    if (received.problem === 'layers') {
      throw new Error(`Caption text does not fit in these layers: ${received.failed.join(', ')}.`);
    }
    if (received.problem) throw new Error(errors[received.problem] ?? errors.render);
    const png = Buffer.from(received.base64, 'base64');
    const output = pngSize(png);
    if (!allowedSize(output) || png.length > maxOutputBytes ||
        output.width !== received.width || output.height !== received.height) {
      throw new Error('Chrome did not return a valid PNG.');
    }
    return { data: received.base64, width: output.width, height: output.height, bytes: png.length };
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}
