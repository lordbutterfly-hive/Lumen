/**
 * The picture a shared post link carries (`og:image` / `twitter:image`).
 *
 * ★ WHY THIS EXISTS (2026-11-16, reader report on the Hive Discord: "It's been all the
 * links I've tried to share. I have to change to a different frontend to get the
 * thumbnail to print.")
 *
 * The share card only ever looked at `json_metadata.image`. A post that has pictures in
 * its body but no `image` field fell straight through to Lumen's generated text card,
 * while PeakD, for the same post, shows the first picture of the body. Lumen's own editor
 * writes no `image` unless the author clicks a cover, and lite posts never write one, so
 * this was most Lumen-written posts. Measured on @magi.network/what-are-zero-knowledge-
 * proofs-magi-evm-integration (published from Lumen 2026-11-16): `json_metadata` holds
 * only format/app/tags, the body opens with an image, PeakD's og:image is that image,
 * Lumen's was the text card.
 *
 * Order, first hit wins:
 *   1. `json_metadata.image[0]`, then `json_metadata.images[0]` (what the author chose)
 *   2. the first image in the body, in reading order: markdown `![](url)`, HTML `<img src>`,
 *      or a bare link to an image file (Hive renderers show all three as pictures)
 *   3. the first YouTube video's thumbnail
 * `undefined` means "no picture": the caller keeps its generated card.
 *
 * Pure on purpose (no wax, no env): `pnpm test:unit` runs under ts-node and dies on any
 * import that pulls in wax. The caller does the proxying.
 */

const YOUTUBE_PREFIX = 'youtu-';

function youtubeThumb(id: string): string {
  return `https://img.youtube.com/vi/${id}/0.jpg`;
}

function isHttpUrl(value: unknown): value is string {
  return typeof value === 'string' && /^https?:\/\/\S+$/i.test(value.trim());
}

/** First usable entry of a metadata image list. The editor's YouTube cover is stored as `youtu-<id>`. */
function fromMetadataList(list: unknown): string | undefined {
  // Some clients write a single string rather than an array. Indexing that with [0]
  // used to hand back its first character ("h") as the card image.
  const first = Array.isArray(list) ? list[0] : list;
  if (typeof first !== 'string') return undefined;
  const value = first.trim();
  if (value.startsWith(YOUTUBE_PREFIX) && /^[a-zA-Z0-9_-]{11}$/.test(value.slice(YOUTUBE_PREFIX.length))) {
    return youtubeThumb(value.slice(YOUTUBE_PREFIX.length));
  }
  return isHttpUrl(value) ? value : undefined;
}

const MARKDOWN_IMAGE = /!\[[^\]]*\]\(\s*<?(https?:\/\/[^)\s>]+)>?/i;
const HTML_IMAGE = /<img\b[^>]*?\bsrc\s*=\s*["']?(https?:\/\/[^"'\s>]+)/i;
const BARE_IMAGE = /https?:\/\/[^\s"'<>()[\]]+?\.(?:jpe?g|png|gif|webp)(?:\?[^\s"'<>()[\]]*)?(?=$|[\s"'<>()[\]])/i;
const YOUTUBE_VIDEO = /(?:youtube\.com\/(?:watch\?(?:[^\s"'<>]*&)?v=|embed\/|shorts\/|v\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/i;

/** The first picture in the body, by position, whichever of the three forms it is written in. */
export function firstBodyImage(body: string): string | undefined {
  let best: { at: number; url: string } | undefined;
  for (const pattern of [MARKDOWN_IMAGE, HTML_IMAGE, BARE_IMAGE]) {
    const match = pattern.exec(body);
    if (!match) continue;
    const url = match[1] ?? match[0];
    if (!best || match.index < best.at) best = { at: match.index, url };
  }
  if (best) return best.url;
  const video = YOUTUBE_VIDEO.exec(body);
  return video ? youtubeThumb(video[1]) : undefined;
}

/**
 * @param allowBody false for an author whose body images the renderer hides
 *   (image-user-blocklist): the card must not show what the page itself will not.
 */
export function shareCardSourceImage(
  post: { body?: unknown; json_metadata?: unknown } | null | undefined,
  allowBody = true
): string | undefined {
  const meta = (post?.json_metadata ?? undefined) as { image?: unknown; images?: unknown } | undefined;
  const chosen = fromMetadataList(meta?.image) ?? fromMetadataList(meta?.images);
  if (chosen) return chosen;
  if (!allowBody || typeof post?.body !== 'string') return undefined;
  return firstBodyImage(post.body);
}
