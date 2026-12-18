// Pictures placed on pages are stored as blobs on this device, keyed separately from the
// page data so copying/pasting an image never duplicates its bytes.
import { newId } from './ink';
import { kvGet, kvSet } from './store';

const urls = new Map<string, Promise<string | null>>();

export async function putImage(blob: Blob): Promise<string> {
  const key = newId();
  await kvSet('img:' + key, blob);
  urls.set(key, Promise.resolve(URL.createObjectURL(blob)));
  return key;
}

export function imageBlob(key: string): Promise<Blob | undefined> {
  return kvGet<Blob>('img:' + key);
}

/** Object URL for showing the image; null if the bytes are missing on this device. */
export function imageURL(key: string): Promise<string | null> {
  let u = urls.get(key);
  if (!u) {
    u = imageBlob(key).then((b) => (b ? URL.createObjectURL(b) : null));
    urls.set(key, u);
  }
  return u;
}
