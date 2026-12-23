import express from 'express';
import path from 'path';

import 'dotenv/config';

import { rtm, web } from './slackClient';
import handleMessage from './handleMessage';
import { gatherEmoji } from './emojiList';
import handleReaction from './handleReaction';
import { setSelf } from './self';
import { SlackSelf } from './types';
import { startStore } from './db';
import { init as initMessageHistory } from './messageHistoryPersistence';
import { init as initPeople } from './people';
import { startTimer } from './timer';
import { serveSite, SITE_CSP, getSiteOgImage } from './sites';
import { waitForInFlight } from './inFlight';

const app = express();

// Resolve project root: __dirname is dist/server/ when compiled, so go up
// two levels; or one level from server/ when running source directly.
const PROJECT_ROOT = __dirname.includes('dist')
  ? path.resolve(__dirname, '..', '..')
  : path.resolve(__dirname, '..');

rtm.on('reaction_added', handleReaction);

rtm.on('message', handleMessage);

// Set up a webserver
app.listen(process.env.PORT);

const boot = async (): Promise<void> => {
  await startStore();
  await initMessageHistory();
  await initPeople();
  const startResult = await rtm.start();
  const self = (startResult as any).self as SlackSelf;
  gatherEmoji();
  setSelf(self);
};

// Boot immediately
boot().catch((err) => {
  console.error('boot failed', err);
  process.exit(1);
});

// Leave this much of Railway's drain window to post apologies and exit
// before it force-kills the container.
const SHUTDOWN_MARGIN_MS = 10_000;
const MS_PER_SECOND = 1000;

// Railway sends SIGTERM to the old container once the new one is up. Stop
// taking new messages (the new container has them), let running commands
// finish within the drain window, and apologize in threads for any that
// don't.
let shuttingDown = false;
process.on('SIGTERM', async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  const drainMs =
    Number(process.env.RAILWAY_DEPLOYMENT_DRAINING_SECONDS || 0) *
    MS_PER_SECOND;
  try {
    await rtm.disconnect();
    const leftover = await waitForInFlight(
      Math.max(0, drainMs - SHUTDOWN_MARGIN_MS)
    );
    console.log(`shutting down with ${leftover.length} command(s) unfinished`);
    await Promise.all(
      leftover.map(({ channel, threadTs }) =>
        web.chat.postMessage({
          channel,
          thread_ts: threadTs,
          text: 'oops, got trapped in a deployment, send it again :pray:',
        })
      )
    );
  } catch (e: any) {
    console.error('shutdown error', e.message);
  }
  process.exit(0);
});

// Start our clock event listener
startTimer();

app.get('/', (_req, res) => {
  res.sendFile(path.join(PROJECT_ROOT, 'public/index.html'));
});

app.get('/s/:slug/og.png', async (req, res) => {
  try {
    const png = await getSiteOgImage(req.params.slug);
    if (!png) {
      res.status(404).send('not found');
      return;
    }
    res.type('png').send(png);
  } catch (e: any) {
    console.error('site og image error', e.message);
    res.status(500).send('error');
  }
});

app.get('/s/:slug', async (req, res) => {
  try {
    const html = await serveSite(req.params.slug);
    if (!html) {
      res.status(404).send('not found');
      return;
    }
    res.set('Content-Security-Policy', SITE_CSP);
    res.type('html').send(html);
  } catch (e: any) {
    console.error('serve site error', e.message);
    res.status(500).send('error');
  }
});

app.get('/status', (_req, res) => {
  console.log('got status ping');
  console.log(rtm.connected);
  if (rtm.connected) {
    console.log('send online');
    res.send({
      status: 'ONLINE',
    });
  } else {
    console.log('send offline');
    res.send({
      status: 'OFFLINE',
    });
  }
});

app.get('/status.png', (_req, res) => {
  if (rtm.connected) {
    res.sendFile(path.join(PROJECT_ROOT, 'public/online.png'));
  } else {
    res.sendFile(path.join(PROJECT_ROOT, 'public/offline.png'));
  }
});

app.post('/start', async (_req, res) => {
  await boot();
  res.sendStatus(200);
});

app.post('/stop', async (_req, res) => {
  await rtm.disconnect();
  setSelf(undefined);
  res.sendStatus(200);
});

export { boot };
