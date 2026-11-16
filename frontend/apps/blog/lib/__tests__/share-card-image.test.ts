/**
 * UNIT TESTS for `lib/share-card-image.ts`: which picture a shared post link carries.
 *
 * Run by `pnpm --filter @hive/blog test:unit` (every `lib/**\/*.test.ts` under ts-node,
 * own harness, non-zero exit on failure).
 *
 * The first fixture is VERBATIM from mainnet, read 2026-11-16 via
 * `condenser_api.get_content["magi.network","what-are-zero-knowledge-proofs-magi-evm-integration"]`:
 * a post published from Lumen with an image in its body and no `image` field. PeakD's
 * og:image for it is that body image; Lumen's was its generated text card.
 */
import { firstBodyImage, shareCardSourceImage } from '../share-card-image';

let checks = 0;
let failures = 0;

function ok(label: string, actual: unknown, expected: unknown) {
  checks++;
  if (actual === expected) {
    console.log(`  ok    ${label}`);
  } else {
    failures++;
    console.error(`  FAIL  ${label} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function group(name: string) {
  console.log(`\n${name}`);
}

const MAGI_IMAGE = 'https://images.hive.blog/DQmZRKjV4wuLi1QEBBFWBeEw9q9ejeDrqiYSiiaBMS8WQrb/image.png';
const MAGI_POST = {
  json_metadata: { format: 'markdown+html', app: 'lumen/1.0', tags: ['magi', 'launch', 'development'] },
  body: ` ![image.png](${MAGI_IMAGE}) \n\n\n\n# Magi EVM\n\nThe Ethereum bridge is Magi's next big release.`
};

group('the reported case: a Lumen post with a body image and no image field');
ok('magi.network post gets its body image', shareCardSourceImage(MAGI_POST), MAGI_IMAGE);

group('what the author chose wins');
ok(
  'json_metadata.image[0] beats the body',
  shareCardSourceImage({ ...MAGI_POST, json_metadata: { image: ['https://files.peakd.com/a.jpg'] } }),
  'https://files.peakd.com/a.jpg'
);
ok(
  'json_metadata.images[0] when image is absent',
  shareCardSourceImage({ body: '', json_metadata: { images: ['https://i.ecency.com/b.png'] } }),
  'https://i.ecency.com/b.png'
);
ok(
  'empty image[0] falls through to images[0]',
  shareCardSourceImage({ body: '', json_metadata: { image: [''], images: ['https://i.ecency.com/b.png'] } }),
  'https://i.ecency.com/b.png'
);
ok(
  'editor YouTube cover youtu-<id> becomes a real thumbnail URL',
  shareCardSourceImage({ body: '', json_metadata: { image: ['youtu-1SQYfGVTw2Y'] } }),
  'https://img.youtube.com/vi/1SQYfGVTw2Y/0.jpg'
);
ok(
  'a non-URL image[0] is skipped, body used instead',
  shareCardSourceImage({ ...MAGI_POST, json_metadata: { image: ['not a url'] } }),
  MAGI_IMAGE
);

group('body forms, first by reading order');
ok('markdown image', firstBodyImage('text ![a](https://x.com/1.jpg) more'), 'https://x.com/1.jpg');
ok('markdown image with a title', firstBodyImage('![a](https://x.com/1.jpg "cap")'), 'https://x.com/1.jpg');
ok('markdown image with no extension', firstBodyImage('![](https://usermedia.actifit.io/MWJIWUY5)'), 'https://usermedia.actifit.io/MWJIWUY5');
ok('html img', firstBodyImage('<center><img src="https://x.com/2.png" width="600"></center>'), 'https://x.com/2.png');
ok("html img single quotes", firstBodyImage("<img alt='a' src='https://x.com/3.webp'>"), 'https://x.com/3.webp');
ok('bare image link', firstBodyImage('look\nhttps://files.peakd.com/file/peakd-hive/u/abc.jpg\nend'), 'https://files.peakd.com/file/peakd-hive/u/abc.jpg');
ok('bare image link with query', firstBodyImage('https://x.com/p.png?w=2 next'), 'https://x.com/p.png?w=2');
ok(
  'earliest wins: html img before a later markdown image',
  firstBodyImage('<img src="https://x.com/first.png">\n\n![b](https://x.com/second.jpg)'),
  'https://x.com/first.png'
);
ok(
  'earliest wins: markdown before a later bare link',
  firstBodyImage('![a](https://x.com/first.jpg)\nhttps://x.com/second.png'),
  'https://x.com/first.jpg'
);
ok('a page link is not an image', firstBodyImage('see https://peakd.com/@a/b for more'), undefined);
ok('a .png inside a longer path segment is not cut short', firstBodyImage('https://x.com/a.png.html'), undefined);
ok('no images, no video', firstBodyImage('just words'), undefined);
ok('youtube watch link', firstBodyImage('watch https://www.youtube.com/watch?v=1SQYfGVTw2Y now'), 'https://img.youtube.com/vi/1SQYfGVTw2Y/0.jpg');
ok('youtu.be link', firstBodyImage('https://youtu.be/1SQYfGVTw2Y'), 'https://img.youtube.com/vi/1SQYfGVTw2Y/0.jpg');
ok(
  'a picture beats a video that comes before it',
  firstBodyImage('https://youtu.be/1SQYfGVTw2Y\n![a](https://x.com/1.jpg)'),
  'https://x.com/1.jpg'
);

group('guards');
ok('allowBody=false (image-blocklisted author) gives no body picture', shareCardSourceImage(MAGI_POST, false), undefined);
ok(
  'allowBody=false still honours the metadata image',
  shareCardSourceImage({ ...MAGI_POST, json_metadata: { image: ['https://x.com/m.jpg'] } }, false),
  'https://x.com/m.jpg'
);
ok('null post', shareCardSourceImage(null), undefined);
ok('missing body and metadata', shareCardSourceImage({}), undefined);
ok('non-string body', shareCardSourceImage({ body: 42 as unknown }), undefined);
ok('a single-string image field is read as one URL', shareCardSourceImage({ body: '', json_metadata: { image: 'https://x.com/s.jpg' } }), 'https://x.com/s.jpg');
ok('a non-string, non-array image field is ignored', shareCardSourceImage({ body: '', json_metadata: { image: { u: 1 } } }), undefined);

if (failures === 0) {
  console.log(`\nshare-card-image: ALL ${checks} CHECKS PASSED`);
  process.exit(0);
} else {
  console.error(`\nshare-card-image: ${failures}/${checks} CHECK(S) FAILED`);
  process.exit(1);
}
