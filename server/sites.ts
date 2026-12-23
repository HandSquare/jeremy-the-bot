import crypto from 'crypto';
import OpenAI from 'openai';
import { web } from './slackClient';
import { addReactionOnce } from './reactionUtils';
import generateSlug from './generateSlug';
import checkSite, { screenshotSite } from './checkSite';
import { getSite, saveSite, findSiteByThread, Site } from './db';
import { SlackMessageEvent } from './types';
import * as people from './people';

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// Random hex chars appended to the slug so two sites with the same topic don't collide.
const SLUG_SUFFIX_BYTES = 3;
// Max characters of the prompt reused as the og:description.
const DESCRIPTION_MAX_LEN = 200;

const INSTRUCTIONS =
  'You build small, self-contained single-page websites. ' +
  'Reply with ONLY one complete HTML document (starting with <!DOCTYPE html>), no markdown fences, no commentary. ' +
  'Put all CSS and JS inline. You may load libraries from public CDNs (e.g. Chart.js, D3, Leaflet) via <script src>. ' +
  'Include a descriptive <title>. Make it look good and work on mobile. ' +
  'When the request involves real-world facts or data, use web search to research it first, embed the real data in the page, ' +
  'and cite sources in a small footer. Never invent numbers and present them as real. ' +
  'Only use services that work without an API key. ' +
  'Write only copy that carries content or tells people how to use the page. No decorative filler: no eyebrow labels, ' +
  'status pills or badges, taglines, or text describing the page itself (like "interactive experiment" or "fabric study"). ' +
  'Keep titles plain.';

export const siteBaseUrl = (): string => {
  const domain = process.env.RAILWAY_PUBLIC_DOMAIN;
  return domain ? `https://${domain}` : `http://localhost:${process.env.PORT}`;
};

const siteUrl = (slug: string, version: number) =>
  // ?v busts Slack's unfurl cache when a site is updated in place.
  `${siteBaseUrl()}/s/${slug}?v=${version}`;

const extractHtml = (text: string): string => {
  const fenced = text.match(/```(?:html)?\s*([\s\S]*?)```/i);
  const html = (fenced ? fenced[1] : text).trim();
  if (!/<html[\s>]/i.test(html)) throw new Error('model did not return HTML');
  // Models often invent subresource-integrity hashes, which makes the browser
  // block the CDN file. Drop them.
  return html.replace(/\s+integrity=(["'])[^"']*\1/gi, '');
};

const generateOnce = async (input: string): Promise<string> => {
  const response = await openai.responses.create({
    model: 'gpt-5.6-luna',
    tools: [{ type: 'web_search_preview' }],
    instructions: INSTRUCTIONS,
    input,
  });
  return extractHtml(response.output_text);
};

// Rounds of "here's what broke, fix it" after the first draft.
const MAX_FIX_ROUNDS = 2;

// Generates the page, then loads it in a headless browser and feeds any
// errors back to the model until it comes back clean or we run out of rounds.
// Adds the chat's people dictionary entries for anyone the request mentions,
// so "make a fan page for Dave" knows who Dave is.
const withCast = (input: string, request: string): string => {
  const cast = people.describeCast(request);
  return cast
    ? `${cast}These are real people from the group chat; use these descriptions when the request mentions them.\n\n${input}`
    : input;
};

const generateHtml = async (
  input: string,
  request: string
): Promise<string> => {
  let html = await generateOnce(withCast(input, request));
  for (let round = 1; round <= MAX_FIX_ROUNDS; round++) {
    const problems = await checkSite(html, SITE_CSP);
    if (!problems.length) break;
    console.log(`site check round ${round}:`, problems);
    html = await generateOnce(
      `This page is broken when loaded in a browser:\n- ${problems.join(
        '\n- '
      )}\n\n` +
        `Fix these problems and return the full corrected HTML document. Keep everything else the same.\n\n${html}`
    );
  }
  return html;
};

const postLink = async (
  event: SlackMessageEvent,
  threadTs: string,
  text: string,
  // Also show the thread reply in the channel ("Also send to channel").
  broadcast = false
) => {
  await web.chat.postMessage({
    channel: event.channel,
    thread_ts: threadTs,
    reply_broadcast: broadcast,
    text,
    unfurl_links: true,
  });
};

// Builds running in this process, so a deploy can tell their threads they died.
const activeBuilds = new Map<string, { channel: string; threadTs: string }>();

const withErrorReply = async (
  event: SlackMessageEvent,
  threadTs: string,
  fn: () => Promise<void>
) => {
  await addReactionOnce(event.channel, event.ts, 'hammer_and_wrench');
  activeBuilds.set(event.ts, { channel: event.channel, threadTs });
  try {
    await fn();
  } catch (e: any) {
    console.log('site error', e);
    await web.chat.postMessage({
      channel: event.channel,
      thread_ts: threadTs,
      text: `error sry: ${e.message}`,
    });
  } finally {
    activeBuilds.delete(event.ts);
  }
};

// Called on SIGTERM: Railway is replacing this container, so any build in
// progress is about to die. Tell each thread so people can re-send.
export const notifyInterruptedBuilds = () =>
  Promise.all(
    [...activeBuilds.values()].map(({ channel, threadTs }) =>
      web.chat.postMessage({
        channel,
        thread_ts: threadTs,
        text: 'oops, got trapped in a deployment, send it again :pray:',
      })
    )
  );

// A one-line Jeremy-style quip to go with the link. Runs alongside the build,
// so it adds no wait; returns '' on failure so the link still posts.
const makeQuip = async (request: string): Promise<string> => {
  try {
    const response = await openai.responses.create({
      model: 'gpt-5.4-nano',
      instructions:
        'You are Jeremy, a guy in a Slack group chat who often responds with stupid puns. ' +
        'You just built a little website for a friend. Write ONE short line (under 15 words) to post with the link, ' +
        'ideally a pun about what they asked for. No link, no greeting, no quotes, at most one emoji.',
      input: request,
    });
    return response.output_text.trim();
  } catch (e: any) {
    console.log('site quip error', e.message);
    return '';
  }
};

const withQuip = (quip: string, rest: string) =>
  quip ? `${quip}\n${rest}` : rest;

export const makeSite = (event: SlackMessageEvent, prompt: string) => {
  const threadTs = event.thread_ts || event.ts;
  return withErrorReply(event, threadTs, async () => {
    const [html, baseSlug, quip] = await Promise.all([
      generateHtml(`Build this: ${prompt}`, prompt),
      generateSlug(prompt),
      makeQuip(prompt),
    ]);
    const slug = `${baseSlug}-${crypto
      .randomBytes(SLUG_SUFFIX_BYTES)
      .toString('hex')}`;
    const site: Site = {
      html,
      prompt,
      channel: event.channel,
      threadTs,
      version: 1,
      updatedAt: Date.now(),
    };
    await saveSite(slug, site);
    await prewarmOgImage(slug);
    await postLink(
      event,
      threadTs,
      withQuip(
        quip,
        `${siteUrl(
          slug,
          site.version
        )}\nreply in this thread with "jeremy, ..." to change it`
      ),
      true
    );
  });
};

export const findThreadSite = (event: SlackMessageEvent) =>
  event.thread_ts ? findSiteByThread(event.channel, event.thread_ts) : null;

export const updateSite = (
  event: SlackMessageEvent,
  slug: string,
  site: Site,
  request: string
) =>
  withErrorReply(event, site.threadTs, async () => {
    const [html, quip] = await Promise.all([
      generateHtml(
        `Here is the current site:\n\n${site.html}\n\nApply this change and return the full updated HTML document: ${request}`,
        request
      ),
      makeQuip(`${site.prompt} (they asked to change: ${request})`),
    ]);
    const updated: Site = {
      ...site,
      html,
      version: site.version + 1,
      updatedAt: Date.now(),
    };
    await saveSite(slug, updated);
    await prewarmOgImage(slug);
    await postLink(
      event,
      site.threadTs,
      withQuip(quip, siteUrl(slug, updated.version))
    );
  });

const escapeAttr = (s: string) =>
  s
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

const injectMeta = (slug: string, site: Site): string => {
  const title = site.html.match(/<title>([\s\S]*?)<\/title>/i)?.[1] || slug;
  const url = siteUrl(slug, site.version);
  const meta = [
    `<meta property="og:title" content="${escapeAttr(title)}">`,
    `<meta property="og:description" content="${escapeAttr(
      site.prompt.slice(0, DESCRIPTION_MAX_LEN)
    )}">`,
    `<meta property="og:url" content="${escapeAttr(url)}">`,
    `<meta property="og:image" content="${escapeAttr(
      `${siteBaseUrl()}/s/${slug}/og.png?v=${site.version}`
    )}">`,
    '<meta name="twitter:card" content="summary_large_image">',
  ].join('\n');
  return /<head[^>]*>/i.test(site.html)
    ? site.html.replace(/<head[^>]*>/i, (m) => `${m}\n${meta}`)
    : `${meta}\n${site.html}`;
};

// Sandbox blocks top-level navigation tricks; allow-same-origin keeps a real
// origin so pages send a Referer (OSM tiles 403 without one) and can use
// localStorage. Low stakes (see AGENTS.md), so we accept that page scripts
// could call the bot's own endpoints.
const SITE_CSP =
  'sandbox allow-scripts allow-forms allow-popups allow-modals allow-same-origin';

export const serveSite = async (slug: string): Promise<string | null> => {
  const site = await getSite(slug);
  return site ? injectMeta(slug, site) : null;
};

export { SITE_CSP };

// Screenshots cached in memory per slug+version; Slack fetches og:image once
// per unfurl, and a restart just means one re-fetch.
const ogCache = new Map<string, Buffer>();

// Renders the preview before the link is posted, so Slack's unfurl (which
// gives up after a few seconds) gets a cached image instead of waiting.
const prewarmOgImage = (slug: string) =>
  getSiteOgImage(slug).catch((e) => console.log('og prewarm error', e.message));

export const getSiteOgImage = async (slug: string): Promise<Buffer | null> => {
  const site = await getSite(slug);
  if (!site) return null;
  const key = `${slug}@${site.version}`;
  const cached = ogCache.get(key);
  if (cached) return cached;
  // Our own Chromium: thum.io returns 403 to requests from Railway.
  const data = await screenshotSite(site.html, SITE_CSP);
  ogCache.set(key, data);
  return data;
};
