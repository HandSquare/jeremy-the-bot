import fs from 'fs';
import path from 'path';
import os from 'os';
import { spawn } from 'child_process';
import { web } from './slackClient';
import { addReactionOnce } from './reactionUtils';
import { SlackMessageEvent } from './types';

// Resolve project root: __dirname is dist/server/ when compiled
const PROJECT_ROOT = __dirname.includes('dist')
  ? path.resolve(__dirname, '..', '..')
  : path.resolve(__dirname, '..');
const LOCAL_YT_DLP = path.join(PROJECT_ROOT, 'bin', 'yt-dlp');
const ytDlpBin = fs.existsSync(LOCAL_YT_DLP) ? LOCAL_YT_DLP : 'yt-dlp';

const downloadWithYtDlp = (url: string, outPath: string): Promise<void> =>
  new Promise((resolve, reject) => {
    const proc = spawn(ytDlpBin, [
      '--no-warnings',
      '--no-playlist',
      '-f',
      'mp4/best',
      '-o',
      outPath,
      url,
    ]);
    let stderr = '';
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`yt-dlp exited ${code}: ${stderr.slice(-500)}`));
    });
  });

const APIFY_INSTAGRAM_ACTOR = 'apify~instagram-scraper';
// Hard ceiling in USD per Apify run, so a runaway run can't drain the account.
const APIFY_MAX_CHARGE_USD = 0.05;
const INSTAGRAM_URL = /instagram\.com\//i;
const INSTAGRAM_SHARE_URL = /instagram\.com\/share\//i;
// The post URL a share link redirects to, minus its tracking query (?jplx=...).
const INSTAGRAM_POST_URL =
  /^https:\/\/(?:www\.)?instagram\.com\/(?:reel|reels|p)\/[\w-]+\/?/i;
const SHARE_RESOLVE_TIMEOUT_MS = 10_000;

// Share links (instagram.com/share/<code>) redirect to the real /reel/ or /p/ URL.
// Falls back to the original URL if the redirect doesn't lead to a post.
const resolveInstagramShareUrl = async (url: string): Promise<string> => {
  if (!INSTAGRAM_SHARE_URL.test(url)) return url;
  try {
    const res = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(SHARE_RESOLVE_TIMEOUT_MS),
    });
    const location = res.headers.get('location');
    const postUrl = location
      ? new URL(location, url).href.match(INSTAGRAM_POST_URL)?.[0]
      : undefined;
    if (postUrl) return postUrl;
    console.log(
      `getVideo share link didn't redirect to a post (${res.status} ${location}):`,
      url
    );
  } catch (e: any) {
    console.log('getVideo share link resolve failed:', e.message);
  }
  return url;
};

// File extension for the upload, e.g. 'mp4', 'jpg', 'webp'.
type MediaExt = string;

// Instagram serves photos as WebP or JPEG; name the file to match what it sent.
const imageExt = (contentType: string | null): MediaExt => {
  const subtype = contentType?.split(';')[0].split('/')[1];
  if (!subtype || subtype === 'jpeg') return 'jpg';
  return subtype;
};

// Instagram blocks logged-out yt-dlp, so ask Apify for the post's direct media URL.
// Photo posts (including photo + music, whose audio Apify doesn't expose) send the first image.
const downloadWithApify = async (
  url: string,
  outPath: string
): Promise<MediaExt> => {
  const token = process.env.APIFY_TOKEN;
  if (!token) throw new Error('APIFY_TOKEN not set');
  const endpoint =
    `https://api.apify.com/v2/acts/${APIFY_INSTAGRAM_ACTOR}/run-sync-get-dataset-items` +
    `?maxTotalChargeUsd=${APIFY_MAX_CHARGE_USD}`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      directUrls: [url],
      resultsType: 'posts',
      resultsLimit: 1,
    }),
  });
  if (!res.ok)
    throw new Error(`Apify ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const items: any[] = await res.json();
  const post = items[0];
  const videoUrl =
    post?.videoUrl ||
    post?.childPosts?.find((child: any) => child.videoUrl)?.videoUrl;
  const mediaUrl =
    videoUrl || post?.displayUrl || post?.childPosts?.[0]?.displayUrl;
  if (!mediaUrl) throw new Error('Apify: no media in post');
  const media = await fetch(mediaUrl);
  if (!media.ok) throw new Error(`Apify media fetch ${media.status}`);
  fs.writeFileSync(outPath, Buffer.from(await media.arrayBuffer()));
  return videoUrl ? 'mp4' : imageExt(media.headers.get('content-type'));
};

// Instagram goes through Apify first; everything else (and Apify failures) uses yt-dlp.
const downloadVideo = async (
  url: string,
  outPath: string
): Promise<MediaExt> => {
  const target = await resolveInstagramShareUrl(url);
  if (INSTAGRAM_URL.test(target)) {
    try {
      return await downloadWithApify(target, outPath);
    } catch (e: any) {
      console.log('getVideo Apify failed, falling back to yt-dlp:', e.message);
    }
  }
  await downloadWithYtDlp(target, outPath);
  return 'mp4';
};

const RATE_LIMIT_RETRY_MS = 30_000;
const GENERAL_RETRY_MS = 120_000;
const isRateLimitError = (err: Error) =>
  /rate-limit|rate limit|429|too many requests|login required/i.test(
    err.message || ''
  );

const isNoMediaError = (err: Error) =>
  /no video|no media|unsupported url|there's no video|unable to extract/i.test(
    err.message || ''
  );

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const getVideo = async (
  event: SlackMessageEvent,
  url: string
): Promise<void> => {
  await addReactionOnce(event.channel, event.ts, 'eyes');

  const id = `video-${Date.now()}`;
  const outPath = path.join(os.tmpdir(), `${id}.mp4`);
  let ext: MediaExt = 'mp4';

  try {
    try {
      ext = await downloadVideo(url, outPath);
    } catch (e: any) {
      if (!isRateLimitError(e)) throw e;
      console.log('getVideo rate-limited, retrying in 30s:', e.message);
      await sleep(RATE_LIMIT_RETRY_MS);
      ext = await downloadVideo(url, outPath);
    }
    const buffer = fs.readFileSync(outPath);
    const uploadArgs = {
      channel_id: event.channel,
      file: buffer,
      filename: `${id}.${ext}`,
    } as any;
    if (event.thread_ts) uploadArgs.thread_ts = event.thread_ts;
    await web.filesUploadV2(uploadArgs);
  } catch (e: any) {
    if (isNoMediaError(e)) {
      console.log('getVideo no media, skipping:', url);
      web.reactions
        .remove({
          channel: event.channel,
          timestamp: event.ts,
          name: 'eyes',
        })
        .catch(() => {});
    } else {
      console.log('getVideo error, will retry in 2 min:', e.message);
      await web.chat.postMessage({
        text: "this isn't working right now but i'll try again in a bit",
        channel: event.channel,
        thread_ts: event.thread_ts || event.ts,
      });
      let succeeded = false;
      for (let attempt = 1; attempt <= 2; attempt++) {
        await sleep(GENERAL_RETRY_MS);
        try {
          ext = await downloadVideo(url, outPath);
          const retryBuffer = fs.readFileSync(outPath);
          const retryArgs = {
            channel_id: event.channel,
            file: retryBuffer,
            filename: `${id}.${ext}`,
          } as any;
          if (event.thread_ts) retryArgs.thread_ts = event.thread_ts;
          await web.filesUploadV2(retryArgs);
          succeeded = true;
          break;
        } catch (retryErr: any) {
          console.log(`getVideo retry ${attempt}/2 failed:`, retryErr.message);
        }
      }
      if (!succeeded) {
        await web.chat.postMessage({
          text: "i couldn't grab that one, sorry :(",
          channel: event.channel,
          thread_ts: event.thread_ts || event.ts,
        });
      }
    }
  } finally {
    fs.promises.unlink(outPath).catch(() => {});
  }
};

export default getVideo;
