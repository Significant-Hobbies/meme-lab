import { boundedBytes } from '../worker/src/meme-composition.mjs';
import { maxGalleryImageBytes, rasterMimeTypes } from './render-png.mjs';

const origin = 'https://memes.significanthobbies.com';

export async function readGalleryImage(record, { signal, fetchImpl = fetch } = {}) {
  const url = new URL('/api/create/media/' + encodeURIComponent(record.id), origin);
  if (record.media_revision) url.searchParams.set('v', record.media_revision);
  const timeout = AbortSignal.timeout(12_000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    // Only request the same first-party image as Studio. No caption or request
    // context is sent, and another host cannot be reached by a redirect.
    const response = await fetchImpl(url, { redirect: 'error', credentials: 'omit', signal: requestSignal });
    const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (!response.ok || !rasterMimeTypes.includes(mime) ||
        Number(response.headers.get('content-length')) > maxGalleryImageBytes) {
      await response.body?.cancel();
      throw new Error();
    }
    const bytes = await boundedBytes(response.body, maxGalleryImageBytes);
    return { source_mime: mime, source_base64: Buffer.from(bytes).toString('base64') };
  } catch {
    throw new Error('Could not load this gallery source image within the Studio limits.');
  }
}
