import { requireOptionalNativeModule, type EventSubscription } from 'expo-modules-core';

/** An image pasted from the keyboard, already copied into the app's cache. */
export interface PastedImage {
  uri: string;
  name: string;
  mime: string;
  size: number;
}

interface ImagePasteNative {
  attach(viewTag: number): Promise<boolean>;
  detach(viewTag: number): Promise<void>;
  addListener(event: 'onImagePaste', listener: (e: { files: PastedImage[] }) => void): EventSubscription;
}

// Android only; elsewhere (iOS, web, an older build) pasting images is simply not offered.
const native = requireOptionalNativeModule<ImagePasteNative>('ImagePaste');

export const imagePasteAvailable = native !== null;

// Fields that should take images, and whether the native side has found each one yet.
const fields = new Map<number, { attached: boolean }>();

// attach() answers false when the native text field doesn't exist yet: React's effects can run a
// moment before the view is created (new architecture). Then the keyboard is never told the field
// takes images and says the app "does not support image pasting". So: try again until it is there.
const RETRY_MS = 150;
const RETRIES = 40; // about 6 seconds

function attach(viewTag: number, left = RETRIES): void {
  const field = fields.get(viewTag);
  if (!native || !field || field.attached) return;
  const done = (ok: boolean) => {
    if (fields.get(viewTag) !== field) return; // turned off (or on again) meanwhile
    if (ok) field.attached = true;
    else if (left > 0) setTimeout(() => attach(viewTag, left - 1), RETRY_MS);
  };
  // A view that isn't there yet answers false, or fails, depending on the React Native version.
  native.attach(viewTag).then(done, () => done(false));
}

/**
 * Lets the text field with this native tag take images from the keyboard; `onPaste` gets them.
 * Returns a function that undoes it.
 */
export function enableImagePaste(viewTag: number, onPaste: (files: PastedImage[]) => void): () => void {
  if (!native) return () => undefined;
  const sub = native.addListener('onImagePaste', (e) => onPaste(e.files));
  const field = { attached: false };
  fields.set(viewTag, field);
  attach(viewTag);
  return () => {
    sub.remove();
    if (fields.get(viewTag) === field) fields.delete(viewTag);
    void native.detach(viewTag).catch(() => undefined);
  };
}

/**
 * Call when the field gets focus: if it still isn't set up (the tries above ran out, say), this
 * sets it up now, while the keyboard is connecting to it.
 */
export function ensureImagePaste(viewTag: number | null | undefined): void {
  if (viewTag != null) attach(viewTag, 3);
}
