import { coverImageType, MIME_TYPES } from "../../cli/lib/mime.mjs";
import { ApiError } from "./http";

interface CoverImage {
  bytes: Uint8Array;
  contentType: string;
}

export type CoverLoader = () => Promise<CoverImage>;

export function coverImage(bytes: Uint8Array, declared?: string): CoverImage {
  const contentType = coverImageType(bytes);
  if (!contentType || (declared && !declared.toLowerCase().startsWith("image/"))) {
    throw new ApiError(415, "unsupported_media", "Choose a JPEG, PNG, WebP, GIF or HEIC/HEIF cover image.");
  }
  return { bytes, contentType };
}

export async function publishCover(media: R2Bucket, tripId: string, { bytes, contentType }: CoverImage): Promise<string> {
  const extension = Object.entries(MIME_TYPES).find(([, type]) => type === contentType)?.[0] ?? "jpg";
  const key = `public/covers/${tripId}/${crypto.randomUUID()}.${extension}`;
  await media.put(key, bytes, { httpMetadata: { contentType } });
  return key;
}
