import { initializeApp, cert, ServiceAccount } from 'firebase-admin/app';
import { getFirestore, Firestore } from 'firebase-admin/firestore';
import { SlackMessage } from './types';

let store: Firestore;

export async function startStore(): Promise<void> {
  const creds = {
    type: process.env.TYPE,
    project_id: process.env.PROJECT_ID,
    private_key_id: process.env.PRIVATE_KEY_ID,
    private_key: process.env.PRIVATE_KEY!.replace(/\\n/g, '\n'),
    client_email: process.env.CLIENT_EMAIL,
    client_id: process.env.CLIENT_ID,
    auth_uri: process.env.AUTH_URI,
    token_uri: process.env.TOKEN_URI,
    auth_provider_x509_cert_url: process.env.AUTH_PROVIDER_X509_CERT_URL,
    client_x509_cert_url: process.env.CLIENT_X509_CERT_URL,
  };

  initializeApp({
    credential: cert(creds as ServiceAccount),
  });
  store = getFirestore();
  store.settings({ ignoreUndefinedProperties: true });
}

export const getState = () => {
  return store.doc('main/state');
};

export const updateState = (diff: Record<string, any>) => {
  return store.doc('main/state').update(diff);
};

export const getStateValue = async (field: string) => {
  return (await getState().get()).get(field);
};

export const claimStateCooldown = async (
  field: string,
  cooldownMs: number
): Promise<boolean> => {
  const ref = store.doc('main/state');
  return store.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    const lastClaimedAt = Number(snapshot.get(field)) || 0;
    const now = Date.now();
    if (now - lastClaimedAt < cooldownMs) return false;
    transaction.update(ref, { [field]: now });
    return true;
  });
};

export const loadAllChannelHistories = async (): Promise<
  Record<string, SlackMessage[]>
> => {
  const snapshot = await store.collection('messageHistory').get();
  const result: Record<string, SlackMessage[]> = {};
  snapshot.forEach((doc) => {
    result[doc.id] = doc.data().messages || [];
  });
  return result;
};

export const saveChannelHistory = (
  channelId: string,
  messages: SlackMessage[]
) => {
  return store
    .doc(`messageHistory/${channelId}`)
    .set({ messages, updatedAt: Date.now() });
};

export const deleteChannelHistory = (channelId: string) => {
  return store.doc(`messageHistory/${channelId}`).delete();
};

export interface Site {
  html: string;
  prompt: string;
  channel: string;
  threadTs: string;
  version: number;
  updatedAt: number;
}

export const getSite = async (slug: string): Promise<Site | null> => {
  const snap = await store.doc(`sites/${slug}`).get();
  return snap.exists ? (snap.data() as Site) : null;
};

export const saveSite = (slug: string, site: Site) =>
  store.doc(`sites/${slug}`).set(site);

export const findSiteByThread = async (
  channel: string,
  threadTs: string
): Promise<{ slug: string; site: Site } | null> => {
  const snap = await store
    .collection('sites')
    .where('channel', '==', channel)
    .where('threadTs', '==', threadTs)
    .limit(1)
    .get();
  if (snap.empty) return null;
  const doc = snap.docs[0];
  return { slug: doc.id, site: doc.data() as Site };
};
