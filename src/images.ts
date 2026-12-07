import { randomUUID } from 'node:crypto';
import { ImageInput } from './types';

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_IMAGE_TOTAL_BYTES = 50 * 1024 * 1024;
export function validateImages(raw: unknown): ImageInput[] {
  if (!Array.isArray(raw) || raw.length > 10) throw new Error('Attach up to 10 images per message.');
  let total = 0;
  return raw.map(image => {
    if (!image || typeof image.dataUrl !== 'string') throw new Error('Invalid image attachment.');
    const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]*={0,2})$/.exec(image.dataUrl);
    if (!match || !match[2]) throw new Error('Images must be PNG, JPEG, WebP, or GIF data URLs.');
    const bytes = Buffer.from(match[2], 'base64');
    total += bytes.length;
    if (bytes.length > MAX_IMAGE_BYTES || total > MAX_IMAGE_TOTAL_BYTES) throw new Error('Images exceed the limit (20 MB each, 50 MB total).');
    const mime = match[1];
    const valid = mime === 'image/png' ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      : mime === 'image/jpeg' ? bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
      : mime === 'image/webp' ? bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
      : ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6));
    if (!valid) throw new Error('Image data does not match its declared format.');
    return { id: typeof image.id === 'string' ? image.id : randomUUID(),
      name: typeof image.name === 'string' ? image.name.slice(0, 255) : 'Image', dataUrl: image.dataUrl };
  });
}
