import { web } from './slackClient';
import { SlackMessageEvent } from './types';

const THUM_BASE = 'https://image.thum.io/get/width/1280/wait/5000';
const LOADER_SIZE_THRESHOLD = 50_000;
const RETRY_DELAY_MS = 8_000;

const fetchScreenshot = async (url: string): Promise<Buffer> => {
  const res = await fetch(`${THUM_BASE}/${url}`, {
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`thum.io returned ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Fetches a screenshot, retrying once if thum.io served its small loader image.
export const getScreenshot = async (url: string): Promise<Buffer> => {
  const data = await fetchScreenshot(url);
  if (data.length >= LOADER_SIZE_THRESHOLD) return data;
  await sleep(RETRY_DELAY_MS);
  return fetchScreenshot(url);
};

const sendPageScreenshot = async (
  event: SlackMessageEvent,
  url: string,
  caption: string
): Promise<void> => {
  try {
    const data = await getScreenshot(url);

    await web.filesUploadV2({
      channel_id: event.channel,
      file: data,
      filename: `${caption}.png`,
      initial_comment: caption,
    });
  } catch (e: any) {
    console.error('sendPageScreenshot error:', e.message);
    await web.chat.postMessage({
      channel: event.channel,
      text: `couldn't screenshot that page: ${e.message}`,
      thread_ts: event.thread_ts || event.ts,
    });
  }
};

export default sendPageScreenshot;
