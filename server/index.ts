

import express from 'express';
import cors from 'cors';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { demoMatches, type Match } from './sampleData';
import { predictMatch } from './prediction';
import webpush from 'web-push';
import { createECDH } from 'node:crypto';
const app = express();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const distPath = path.resolve(__dirname, '../dist');

app.use(cors());
app.use(express.json());

const PORT = Number(process.env.PORT || 3001);
const SPORTMONKS_TOKEN = process.env.SPORTMONKS_API_TOKEN;
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || '';
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || '';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || '';
let vapidKeysMatch = false;

try {
  if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(Buffer.from(VAPID_PRIVATE_KEY, 'base64url'));
    const derivedPublicKey = ecdh.getPublicKey('base64url', 'uncompressed');
    vapidKeysMatch = derivedPublicKey === VAPID_PUBLIC_KEY;
  }
} catch {
  vapidKeysMatch = false;
}

console.log('VAPID key pair matches:', vapidKeysMatch);
const pushConfigured = Boolean(
  VAPID_PUBLIC_KEY &&
  VAPID_PRIVATE_KEY &&
  VAPID_SUBJECT
);

if (pushConfigured) {
  webpush.setVapidDetails(
    VAPID_SUBJECT,
    VAPID_PUBLIC_KEY,
    VAPID_PRIVATE_KEY
  );
}
app.get('/api/notifications/public-key', (_req, res) => {
  res.json({
    configured: pushConfigured,
    publicKey: pushConfigured ? VAPID_PUBLIC_KEY : null
  });
});
app.post('/api/notifications/register-device', async (req, res) => {
  const parsed = z.object({
    deviceId: z.string().uuid()
  }).safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({
      error: 'A valid deviceId is required.'
    });
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SECRET_KEY;

  if (!supabaseUrl || !supabaseKey) {
    return res.status(503).json({
      error: 'Notification storage is not configured.'
    });
  }

  try {
    const endpoint = new URL(
      '/rest/v1/notification_devices',
      supabaseUrl
    );

    endpoint.searchParams.set('on_conflict', 'device_id');

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        apikey: supabaseKey,
        Authorization: `Bearer ${supabaseKey}`,
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=minimal'
      },
      body: JSON.stringify({
        device_id: parsed.data.deviceId,
        last_seen_at: new Date().toISOString(),
        active: true
      }),
      signal: AbortSignal.timeout(15000)
    });

    if (!response.ok) {
      throw new Error(await response.text());
    }

    return res.json({
      success: true,
      deviceId: parsed.data.deviceId
    });
  } catch (error) {
    console.error('Device registration failed:', error);

    return res.status(500).json({
      error: 'Could not register this device.'
    });
  }
});
app.post('/api/notifications/subscribe', async (req, res) => {
  const parsed = z.object({
    deviceId: z.string().uuid(),
    subscription: z.object({
      endpoint: z.string().url(),
      keys: z.object({
        p256dh: z.string().min(1),
        auth: z.string().min(1)
      })
    })
  }).safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({
      error: 'Invalid push subscription.'
    });
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SECRET_KEY;

  if (!supabaseUrl || !supabaseKey) {
    return res.status(503).json({
      error: 'Notification storage is not configured.'
    });
  }

  try {
    const endpoint = new URL(
      '/rest/v1/push_subscriptions',
      supabaseUrl
    );

    endpoint.searchParams.set('on_conflict', 'endpoint');

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        apikey: supabaseKey,
        Authorization: `Bearer ${supabaseKey}`,
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=minimal'
      },
      body: JSON.stringify({
        device_id: parsed.data.deviceId,
        endpoint: parsed.data.subscription.endpoint,
        p256dh: parsed.data.subscription.keys.p256dh,
        auth: parsed.data.subscription.keys.auth,
        updated_at: new Date().toISOString()
      }),
      signal: AbortSignal.timeout(15000)
    });

    if (!response.ok) {
      throw new Error(await response.text());
    }

    return res.json({ success: true });
  } catch (error) {
    console.error('Push subscription save failed:', error);

    return res.status(500).json({
      error: 'Could not save push subscription.'
    });
  }
});

app.post('/api/notifications/test-push', async (req, res) => {
  const parsed = z.object({
    deviceId: z.string().uuid()
  }).safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({ error: 'A valid deviceId is required.' });
  }

  if (!pushConfigured) {
    return res.status(503).json({ error: 'Push is not configured.' });
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SECRET_KEY;

  if (!supabaseUrl || !supabaseKey) {
    return res.status(503).json({ error: 'Notification storage is not configured.' });
  }

  try {
    const endpoint = new URL('/rest/v1/push_subscriptions', supabaseUrl);
    endpoint.searchParams.set('select', 'endpoint,p256dh,auth');
    endpoint.searchParams.set('device_id', `eq.${parsed.data.deviceId}`);

    const response = await fetch(endpoint, {
      headers: {
        apikey: supabaseKey,
        Authorization: `Bearer ${supabaseKey}`
      },
      signal: AbortSignal.timeout(15000)
    });

    if (!response.ok) throw new Error(await response.text());

    const subscriptions = await response.json();

    if (!subscriptions.length) {
      return res.status(404).json({ error: 'No push subscription found for this device.' });
    }

    let sent = 0;

    for (const item of subscriptions) {
      await webpush.sendNotification(
        {
          endpoint: item.endpoint,
          keys: { p256dh: item.p256dh, auth: item.auth }
        },
        JSON.stringify({
          title: 'ELITE MATCH AI',
          body: 'Success! Your phone push notifications are working.',
          url: '/'
        })
      );
      sent++;
    }

    return res.json({ success: true, sent });
  } catch (error) {
    console.error('Test push failed details:', {
  message: (error as any)?.message,
  statusCode: (error as any)?.statusCode,
  body: (error as any)?.body,
  headers: (error as any)?.headers
});
    return res.status(500).json({ error: 'Test push could not be delivered.' });
  }
});

app.post('/api/notifications/unsubscribe', async (req, res) => {
  const parsed = z.object({
    deviceId: z.string().uuid(),
    endpoint: z.string().url()
  }).safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({
      error: 'Invalid unsubscribe request.'
    });
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SECRET_KEY;

  if (!supabaseUrl || !supabaseKey) {
    return res.status(503).json({
      error: 'Notification storage is not configured.'
    });
  }

  try {
    const endpoint = new URL(
      '/rest/v1/push_subscriptions',
      supabaseUrl
    );

    endpoint.searchParams.set(
      'device_id',
      `eq.${parsed.data.deviceId}`
    );
    endpoint.searchParams.set(
      'endpoint',
      `eq.${parsed.data.endpoint}`
    );

    const response = await fetch(endpoint, {
      method: 'DELETE',
      headers: {
        apikey: supabaseKey,
        Authorization: `Bearer ${supabaseKey}`
      },
      signal: AbortSignal.timeout(15000)
    });

    if (!response.ok) {
      throw new Error(await response.text());
    }

    return res.json({ success: true });
  } catch (error) {
    console.error('Push unsubscribe failed:', error);

    return res.status(500).json({
      error: 'Could not unsubscribe this device.'
    });
  }
});
app.get('/api/notifications', async (req, res) => {
  const parsed = z.object({
    deviceId: z.string().uuid()
  }).safeParse({
    deviceId: req.query.deviceId
  });

  if (!parsed.success) {
    return res.status(400).json({
      error: 'A valid deviceId is required.'
    });
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SECRET_KEY;

  if (!supabaseUrl || !supabaseKey) {
    return res.status(503).json({
      error: 'Notification storage is not configured.'
    });
  }

  try {
    const endpoint = new URL(
      '/rest/v1/notifications',
      supabaseUrl
    );

    endpoint.searchParams.set(
      'device_id',
      `eq.${parsed.data.deviceId}`
    );
    endpoint.searchParams.set(
      'select',
      'id,type,title,body,data,created_at,read_at'
    );
    endpoint.searchParams.set(
      'order',
      'created_at.desc'
    );
    endpoint.searchParams.set('limit', '50');

    const response = await fetch(endpoint, {
      headers: {
        apikey: supabaseKey,
        Authorization: `Bearer ${supabaseKey}`
      },
      signal: AbortSignal.timeout(15000)
    });

    if (!response.ok) {
      throw new Error(await response.text());
    }

    const notifications = await response.json();

    return res.json({ notifications });
  } catch (error) {
    console.error('Notification history failed:', error);

    return res.status(500).json({
      error: 'Could not load notifications.'
    });
  }
});
app.patch('/api/notifications/:id/read', async (req, res) => {
  const parsed = z.object({
    id: z.string().uuid(),
    deviceId: z.string().uuid()
  }).safeParse({
    id: req.params.id,
    deviceId: req.body?.deviceId
  });

  if (!parsed.success) {
    return res.status(400).json({
      error: 'Invalid notification details.'
    });
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SECRET_KEY;

  if (!supabaseUrl || !supabaseKey) {
    return res.status(503).json({
      error: 'Notification storage is not configured.'
    });
  }

  try {
    const endpoint = new URL(
      '/rest/v1/notifications',
      supabaseUrl
    );

    endpoint.searchParams.set('id', `eq.${parsed.data.id}`);
    endpoint.searchParams.set(
      'device_id',
      `eq.${parsed.data.deviceId}`
    );

    const response = await fetch(endpoint, {
      method: 'PATCH',
      headers: {
        apikey: supabaseKey,
        Authorization: `Bearer ${supabaseKey}`,
        'Content-Type': 'application/json',
        Prefer: 'return=minimal'
      },
      body: JSON.stringify({
        read_at: new Date().toISOString()
      }),
      signal: AbortSignal.timeout(15000)
    });

    if (!response.ok) {
      throw new Error(await response.text());
    }

    return res.json({ success: true });
  } catch (error) {
    console.error('Mark notification read failed:', error);

    return res.status(500).json({
      error: 'Could not update notification.'
    });
  }
});
app.patch('/api/notifications/preferences', async (req, res) => {
  const parsed = z.object({
    deviceId: z.string().uuid(),
    preferences: z.object({
      ai_picks: z.boolean(),
      goals: z.boolean(),
      red_cards: z.boolean(),
      kickoff: z.boolean(),
      full_time: z.boolean(),
      settlements: z.boolean()
    })
  }).safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({
      error: 'Invalid notification preferences.'
    });
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SECRET_KEY;

  if (!supabaseUrl || !supabaseKey) {
    return res.status(503).json({
      error: 'Notification storage is not configured.'
    });
  }

  try {
    const endpoint = new URL(
      '/rest/v1/notification_devices',
      supabaseUrl
    );

    endpoint.searchParams.set(
      'device_id',
      `eq.${parsed.data.deviceId}`
    );

    const response = await fetch(endpoint, {
      method: 'PATCH',
      headers: {
        apikey: supabaseKey,
        Authorization: `Bearer ${supabaseKey}`,
        'Content-Type': 'application/json',
        Prefer: 'return=minimal'
      },
      body: JSON.stringify({
        preferences: parsed.data.preferences,
        last_seen_at: new Date().toISOString()
      }),
      signal: AbortSignal.timeout(15000)
    });

    if (!response.ok) {
      throw new Error(await response.text());
    }

    return res.json({ success: true });
  } catch (error) {
    console.error('Saving preferences failed:', error);

    return res.status(500).json({
      error: 'Could not save notification preferences.'
    });
  }
});
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'elite-match-ai-api'
  });
});

function dateString(date: Date) {
  return date.toISOString().slice(0, 10);
}

function addDays(dateStringValue: string, days: number) {
  const date = new Date(`${dateStringValue}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return dateString(date);
}

function lagosDate(date: Date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Lagos',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);

  const get = (type: string) =>
    parts.find(part => part.type === type)?.value || '';

  return `${get('year')}-${get('month')}-${get('day')}`;
}

function mapFixture(fixture: any) {
  const participants = fixture.participants || [];

  const home = participants.find(
    (team: any) => team.meta?.location === 'home'
  );

  const away = participants.find(
    (team: any) => team.meta?.location === 'away'
  );

  const scores = fixture.scores || [];

  const homeScore = scores.find(
    (item: any) =>
      item.score?.participant === 'home' &&
      item.description === 'CURRENT'
  );

  const awayScore = scores.find(
    (item: any) =>
      item.score?.participant === 'away' &&
      item.description === 'CURRENT'
  );

  return {
    id: String(fixture.id),
    homeTeamId: home?.id ? String(home.id) : null,
    awayTeamId: away?.id ? String(away.id) : null,
    competition: fixture.league?.name || 'Football',
    kickoff: fixture.starting_at
      ? `${fixture.starting_at.replace(' ', 'T')}Z`
      : '',
    home: home?.name || 'Home team',
away: away?.name || 'Away team',
homeLogo: home?.image_path || null,
awayLogo: away?.image_path || null,
    status:
      fixture.state?.developer_name ||
      fixture.state?.name ||
      'UNKNOWN',
    score:
      homeScore && awayScore
        ? `${homeScore.score.goals}-${awayScore.score.goals}`
        : null,
    dataLabel: 'SPORTMONKS'
  };
}

// Save generated picks to Supabase.
async function savePicksToSupabase(picks: any[]) {
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SECRET_KEY;

  if (!supabaseUrl || !supabaseKey) {
    return { submitted: 0, configured: false };
  }

  if (picks.length === 0) {
    return { submitted: 0, configured: true };
  }

  const predictionDay = lagosDate(new Date());

  const rows = picks.map((pick: any) => ({
    match_id: String(pick.matchId),
    prediction_day: predictionDay,
    competition: pick.competition || 'Football',
    kickoff: pick.kickoff || null,
    home_team: pick.home,
    away_team: pick.away,
    market: pick.market,
    estimated_probability: pick.estimatedProbability,
    expected_home_goals: pick.expectedGoals?.home ?? null,
    expected_away_goals: pick.expectedGoals?.away ?? null,
    model: pick.model || 'Unknown',
    model_status: pick.modelStatus || 'EXPERIMENTAL_NOT_VALIDATED',
    status: 'PENDING'
  }));

  const endpoint = new URL('/rest/v1/predictions', supabaseUrl);

  endpoint.searchParams.set(
    'on_conflict',
    'match_id,market,prediction_day'
  );

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      apikey: supabaseKey,
      Authorization: `Bearer ${supabaseKey}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=ignore-duplicates,return=minimal'
    },
    body: JSON.stringify(rows),
    signal: AbortSignal.timeout(15000)
  });

  if (!response.ok) {
    const detail = await response.text();

    throw new Error(
      `Supabase save failed (HTTP ${response.status}): ${detail}`
    );
  }

  return { submitted: rows.length, configured: true };
}

// Create in-app notifications and send phone push alerts.
async function createDeviceNotifications(
  type: 'ai_picks' | 'goals' | 'red_cards' | 'kickoff' | 'full_time' | 'settlements',
  title: string,
  body: string,
  data: Record<string, unknown>,
  dedupeKey: string
) {
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SECRET_KEY;

  if (!supabaseUrl || !supabaseKey) {
    console.error('Notifications: Supabase is not configured.');
    return { notified: 0, pushed: 0 };
  }

  try {
    const devicesUrl = new URL('/rest/v1/notification_devices', supabaseUrl);
    devicesUrl.searchParams.set('select', 'device_id,preferences');
    devicesUrl.searchParams.set('active', 'eq.true');

    const devicesResponse = await fetch(devicesUrl, {
      headers: {
        apikey: supabaseKey,
        Authorization: `Bearer ${supabaseKey}`
      },
      signal: AbortSignal.timeout(15000)
    });

    if (!devicesResponse.ok) {
      throw new Error('Could not load notification devices.');
    }

    const devices = await devicesResponse.json();
    let notified = 0;
    let pushed = 0;

    for (const device of devices) {
      if (device.preferences?.[type] !== true) continue;

      const notificationUrl = new URL('/rest/v1/notifications', supabaseUrl);
      notificationUrl.searchParams.set(
        'on_conflict',
        'device_id,dedupe_key'
      );

      const notificationResponse = await fetch(notificationUrl, {
        method: 'POST',
        headers: {
          apikey: supabaseKey,
          Authorization: `Bearer ${supabaseKey}`,
          'Content-Type': 'application/json',
          Prefer: 'resolution=ignore-duplicates,return=representation'
        },
        body: JSON.stringify([{
          device_id: device.device_id,
          type,
          title,
          body,
          data,
          dedupe_key: dedupeKey
        }]),
        signal: AbortSignal.timeout(15000)
      });

      if (!notificationResponse.ok) {
        console.error('Could not save notification:', await notificationResponse.text());
        continue;
      }

      const inserted = await notificationResponse.json();

      // An empty response means this notification was already saved.
      if (!Array.isArray(inserted) || inserted.length === 0) continue;

      notified++;

      if (!pushConfigured) continue;

      const subscriptionsUrl = new URL('/rest/v1/push_subscriptions', supabaseUrl);
      subscriptionsUrl.searchParams.set('select', 'endpoint,p256dh,auth');
      subscriptionsUrl.searchParams.set('device_id', `eq.${device.device_id}`);

      const subscriptionsResponse = await fetch(subscriptionsUrl, {
        headers: {
          apikey: supabaseKey,
          Authorization: `Bearer ${supabaseKey}`
        },
        signal: AbortSignal.timeout(15000)
      });

      if (!subscriptionsResponse.ok) continue;

      const subscriptions = await subscriptionsResponse.json();

      for (const item of subscriptions) {
        try {
          await webpush.sendNotification(
            {
              endpoint: item.endpoint,
              keys: {
                p256dh: item.p256dh,
                auth: item.auth
              }
            },
            JSON.stringify({
              title,
              body,
              data,
              notificationId: inserted[0].id
            })
          );

          pushed++;
        } catch (error: any) {
          if (error.statusCode === 404 || error.statusCode === 410) {
            const deleteUrl = new URL('/rest/v1/push_subscriptions', supabaseUrl);
            deleteUrl.searchParams.set('endpoint', `eq.${item.endpoint}`);

            await fetch(deleteUrl, {
              method: 'DELETE',
              headers: {
                apikey: supabaseKey,
                Authorization: `Bearer ${supabaseKey}`
              },
              signal: AbortSignal.timeout(15000)
            });
          } else {
            console.error('Push notification failed:', error.message);
          }
        }
      }
    }

    return { notified, pushed };
  } catch (error) {
    console.error('Notification engine error:', error);
    return { notified: 0, pushed: 0 };
  }
    }
        

class SportmonksRateLimitError extends Error {
  statusCode = 429;

  constructor(message = 'Sportmonks rate limit reached.') {
    super(message);
    this.name = 'SportmonksRateLimitError';
  }
}

let sportmonksCooldownUntil = 0;

const sleep = (ms: number) =>
  new Promise(resolve => setTimeout(resolve, ms));

function getRetryDelay(response: Response): number {
  const retryAfter = response.headers.get('Retry-After');

  if (retryAfter) {
    const seconds = Number(retryAfter);

    if (Number.isFinite(seconds)) {
      return Math.max(1000, Math.min(seconds * 1000, 10000));
    }

    const retryDate = Date.parse(retryAfter);

    if (Number.isFinite(retryDate)) {
      return Math.max(1000, Math.min(retryDate - Date.now(), 10000));
    }
  }

  return 3000;
}

async function sportmonksGet(url: URL) {
  if (!SPORTMONKS_TOKEN) {
    throw new Error('SPORTMONKS_API_TOKEN is not configured.');
  }

  const maxRetries = 2;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const remainingCooldown = sportmonksCooldownUntil - Date.now();

    if (remainingCooldown > 0) {
      await sleep(remainingCooldown);
    }

    const response = await fetch(url, {
      headers: {
        Authorization: SPORTMONKS_TOKEN,
        Accept: 'application/json'
      },
      signal: AbortSignal.timeout(15000)
    });

    if (response.status === 429) {
      const retryDelay = getRetryDelay(response);

      sportmonksCooldownUntil = Math.max(
        sportmonksCooldownUntil,
        Date.now() + retryDelay
      );

      if (attempt === maxRetries) {
        throw new SportmonksRateLimitError();
      }

      await sleep(retryDelay);
      continue;
    }

    if (!response.ok) {
      const detail = await response.text();

      throw new Error(
        `Sportmonks returned HTTP ${response.status}: ${detail}`
      );
    }

    const result: any = await response.json();

    if (!Array.isArray(result.data) && !result.data) {
      throw new Error('Unexpected Sportmonks response.');
    }

    return result.data;
  }

  throw new SportmonksRateLimitError();
}

async function getSportmonksFixtures() {
  const startDate = lagosDate(new Date());
  const endDate = addDays(startDate, 7);

  const url = new URL(
    `https://api.sportmonks.com/v3/football/fixtures/between/${startDate}/${endDate}`
  );

  url.searchParams.set(
    'include',
    'participants;league;state;scores'
  );
  url.searchParams.set('per_page', '50');

  const data = await sportmonksGet(url);

  if (!Array.isArray(data)) {
    throw new Error('Unexpected fixtures response.');
  }

  return data.map(mapFixture);
}

type TeamMatch = {
  fixtureId: string;
  opponent: string;
  date: string;
  venue: 'HOME' | 'AWAY';
  result: 'W' | 'D' | 'L';
  goalsFor: number;
  goalsAgainst: number;
};

 
async function getTeamRecentMatches(teamId: string, limit = 5) {
  const endDate = lagosDate(new Date());
  const startDate = addDays(endDate, -365);

  const url = new URL(
    `https://api.sportmonks.com/v3/football/fixtures/between/${startDate}/${endDate}/${teamId}`
  );

  url.searchParams.set(
    'include',
    'participants;league;state;scores'
  );
  url.searchParams.set('order', 'desc');
  url.searchParams.set('per_page', '50');

  const data = await sportmonksGet(url);

  if (!Array.isArray(data)) {
    throw new Error('Unexpected team fixtures response.');
  }

  const finishedStates = [
    'FT',
    'AET',
    'FT_PEN',
    'FINISHED',
    'AFTER_EXTRA_TIME',
    'AFTER_PENALTIES'
  ];

  const completed: TeamMatch[] = [];
  const seenFixtureIds = new Set<string>();

  for (const fixture of data) {
    const fixtureId = String(fixture.id ?? '');

    if (!fixtureId || seenFixtureIds.has(fixtureId)) {
      continue;
    }

    // Mark only after confirming this is a usable completed record.
    const state = String(
      fixture.state?.developer_name ||
      fixture.state?.name ||
      ''
    ).toUpperCase();

    if (!finishedStates.includes(state)) {
      continue;
    }

    const matchDate = fixture.starting_at || '';

    if (!Number.isFinite(Date.parse(matchDate))) {
      continue;
    }

    const participants = fixture.participants || [];

    const home = participants.find(
      (team: any) =>
        String(team.meta?.location || '').toLowerCase() === 'home'
    );

    const away = participants.find(
      (team: any) =>
        String(team.meta?.location || '').toLowerCase() === 'away'
    );

    if (!home || !away) {
      continue;
    }

    const scores = fixture.scores || [];

    const homeScore = scores.find(
      (item: any) =>
        String(item.score?.participant || '').toLowerCase() === 'home' &&
        String(item.description || '').toUpperCase() === 'CURRENT'
    );

    const awayScore = scores.find(
      (item: any) =>
        String(item.score?.participant || '').toLowerCase() === 'away' &&
        String(item.description || '').toUpperCase() === 'CURRENT'
    );

    if (
      homeScore?.score?.goals == null ||
      awayScore?.score?.goals == null
    ) {
      continue;
    }

    const homeGoals = Number(homeScore.score.goals);
    const awayGoals = Number(awayScore.score.goals);

    // Reject malformed scores instead of silently counting them.
    if (
      !Number.isInteger(homeGoals) ||
      !Number.isInteger(awayGoals) ||
      homeGoals < 0 ||
      awayGoals < 0
    ) {
      continue;
    }

    const requestedTeamId = String(teamId);

    const isHome = String(home.id) === requestedTeamId;
    const isAway = String(away.id) === requestedTeamId;

    if (!isHome && !isAway) {
      continue;
    }

    // Convert the fixture score into the requested team's perspective.
    const goalsFor = isHome ? homeGoals : awayGoals;
    const goalsAgainst = isHome ? awayGoals : homeGoals;

    const result: 'W' | 'D' | 'L' =
      goalsFor > goalsAgainst
        ? 'W'
        : goalsFor === goalsAgainst
          ? 'D'
          : 'L';

    completed.push({
      fixtureId,
      opponent: isHome ? away.name : home.name,
      date: matchDate,
      venue: isHome ? 'HOME' : 'AWAY',
      result,
      goalsFor,
      goalsAgainst
    });

    seenFixtureIds.add(fixtureId);
  }

  return completed
    .sort(
      (a, b) =>
        Date.parse(b.date) - Date.parse(a.date)
    )
    .slice(0, Math.max(0, limit));
}

function summarizeTeam(matches: TeamMatch[]) {
  const count = matches.length;

  const goalsFor = matches.reduce(
    (total, match) => total + match.goalsFor,
    0
  );

  const goalsAgainst = matches.reduce(
    (total, match) => total + match.goalsAgainst,
    0
  );

  const cleanSheets = matches.filter(
    match => match.goalsAgainst === 0
  ).length;

  const failedToScore = matches.filter(
    match => match.goalsFor === 0
  ).length;

  const bttsYes = matches.filter(
    match => match.goalsFor > 0 && match.goalsAgainst > 0
  ).length;

  const over15 = matches.filter(
    match => match.goalsFor + match.goalsAgainst >= 2
  ).length;

  const over25 = matches.filter(
    match => match.goalsFor + match.goalsAgainst >= 3
  ).length;

  const over35 = matches.filter(
    match => match.goalsFor + match.goalsAgainst >= 4
  ).length;

  const percentage = (value: number) =>
    count
      ? Number(((value / count) * 100).toFixed(1))
      : null;

  return {
    matchesPlayed: count,
    form: matches.map(match => match.result),

    wins: matches.filter(match => match.result === 'W').length,
    draws: matches.filter(match => match.result === 'D').length,
    losses: matches.filter(match => match.result === 'L').length,

    goalsScored: goalsFor,
    goalsConceded: goalsAgainst,

    averageGoalsScored: count
      ? Number((goalsFor / count).toFixed(2))
      : null,

    averageGoalsConceded: count
      ? Number((goalsAgainst / count).toFixed(2))
      : null,

    cleanSheets: {
      count: cleanSheets,
      percentage: percentage(cleanSheets)
    },

    failedToScore: {
      count: failedToScore,
      percentage: percentage(failedToScore)
    },

    btts: {
      yes: bttsYes,
      no: count - bttsYes,
      yesPercentage: percentage(bttsYes),
      noPercentage: percentage(count - bttsYes)
    },

    goalTotals: {
      over15: {
        count: over15,
        percentage: percentage(over15)
      },
      over25: {
        count: over25,
        percentage: percentage(over25)
      },
      over35: {
        count: over35,
        percentage: percentage(over35)
      }
    },

    recentMatches: matches
  };
}


// ELITE MATCH AI BEST PICKS ENGINE

type BestPickCache = {
  expiresAt: number;
  payload: any;
};

let bestPicksCache: BestPickCache | null = null;

function getMarketCandidates(probabilities: any) {
  return [
    {
      market: 'Home Win',
      probability: probabilities.homeWin
    },
    {
      market: 'Draw',
      probability: probabilities.draw
    },
    {
      market: 'Away Win',
      probability: probabilities.awayWin
    },
    {
      market: 'Home or Draw',
      probability: probabilities.homeOrDraw
    },
    {
      market: 'Away or Draw',
      probability: probabilities.awayOrDraw
    },
    {
      market: 'Over 1.5 Goals',
      probability: probabilities.over15
    },
    {
      market: 'Under 1.5 Goals',
      probability: probabilities.under15
    },
    {
      market: 'Over 2.5 Goals',
      probability: probabilities.over25
    },
    {
      market: 'Under 2.5 Goals',
      probability: probabilities.under25
    },
    {
      market: 'Over 3.5 Goals',
      probability: probabilities.over35
    },
    {
      market: 'Under 3.5 Goals',
      probability: probabilities.under35
    },
    {
      market: 'BTTS - Yes',
      probability: probabilities.bttsYes
    },
    {
      market: 'BTTS - No',
      probability: probabilities.bttsNo
    }
  ].filter(
    item =>
      typeof item.probability === 'number' &&
      Number.isFinite(item.probability)
  );
}

function assessOddsFreshness(updatedAt: string | null) {
  if (!updatedAt) {
    return {
      status: 'UNAVAILABLE',
      ageHours: null
    };
  }

  const updatedTime = Date.parse(updatedAt);

  if (!Number.isFinite(updatedTime) || updatedTime > Date.now()) {
    return {
      status: 'UNAVAILABLE',
      ageHours: null
    };
  }

  const ageHours = Number(
    ((Date.now() - updatedTime) / (1000 * 60 * 60)).toFixed(1)
  );

  return {
    status: ageHours <= 24 ? 'FRESH' : 'STALE',
    ageHours
  };
}
async function getBestAvailableMarketOdds(
  fixtureId: number,
  markets: string[],
  homeTeam: string,
  awayTeam: string
) {
  const marketRules: Record<string, {
    marketId: number;
    matches: (item: any) => boolean;
  }> = {
    'Home Win': {
      marketId: 1,
      matches: item =>
        item.label?.toLowerCase() === 'home'
    },
    'Draw': {
      marketId: 1,
      matches: item =>
        item.label?.toLowerCase() === 'draw'
    },
    'Away Win': {
      marketId: 1,
      matches: item =>
        item.label?.toLowerCase() === 'away'
    }, 
'Home or Draw': {
  marketId: 2,
  matches: item => {
    const label = String(item.label ?? item.name ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '');

    const home = String(homeTeam || '')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '');

    const firstHomeWord = homeTeam
      .toLowerCase()
      .split(/\s+/)[0]
      .replace(/[^a-z0-9]/g, '');

    return [
      'homedraw',
      'drawhome',
      '1x',
      'homeordraw'
    ].includes(label) ||
      (firstHomeWord.length >= 5 &&
        (label === `drawor${firstHomeWord}` ||
         label === `${firstHomeWord}ordraw`)) ||
      label === `drawor${home}` ||
      label === `${home}ordraw`;
  }
},
'Away or Draw': {
  marketId: 2,
  matches: item => {
    const label = String(item.label ?? item.name ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '');

    const away = String(awayTeam || '')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '');

    const firstAwayWord = awayTeam
      .toLowerCase()
      .split(/\s+/)[0]
      .replace(/[^a-z0-9]/g, '');

    return [
      'awaydraw',
      'drawaway',
      'x2',
      'awayordraw'
    ].includes(label) ||
      (firstAwayWord.length >= 5 &&
        (label === `drawor${firstAwayWord}` ||
         label === `${firstAwayWord}ordraw`)) ||
      label === `drawor${away}` ||
      label === `${away}ordraw`;
  }
},
    'Over 1.5 Goals': {
      marketId: 80,
      matches: item =>
        item.label?.toLowerCase() === 'over' &&
        Number(item.total) === 1.5
    },
    'Under 1.5 Goals': {
      marketId: 80,
      matches: item =>
        item.label?.toLowerCase() === 'under' &&
        Number(item.total) === 1.5
    },
    'Over 2.5 Goals': {
      marketId: 80,
      matches: item =>
        item.label?.toLowerCase() === 'over' &&
        Number(item.total) === 2.5
    },
    'Under 2.5 Goals': {
      marketId: 80,
      matches: item =>
        item.label?.toLowerCase() === 'under' &&
        Number(item.total) === 2.5
    },
    'Over 3.5 Goals': {
      marketId: 80,
      matches: item =>
        item.label?.toLowerCase() === 'over' &&
        Number(item.total) === 3.5
    },
    'Under 3.5 Goals': {
      marketId: 80,
      matches: item =>
        item.label?.toLowerCase() === 'under' &&
        Number(item.total) === 3.5
    },
    'BTTS - Yes': {
      marketId: 14,
      matches: item =>
        item.label?.toLowerCase() === 'yes'
    },
    'BTTS - No': {
      marketId: 14,
      matches: item =>
        item.label?.toLowerCase() === 'no'
    }
  };


    const results: Record<string, any> = {};

  try {
    const url = new URL(
      `https://api.sportmonks.com/v3/football/odds/pre-match/fixtures/${fixtureId}`
    );

    url.searchParams.set('include', 'bookmaker;market');

    const odds = await sportmonksGet(url);

    if (!Array.isArray(odds)) {
      return results;
    }

    for (const market of markets) {
      const rule = marketRules[market];

      if (!rule) continue;

      const matchingOdds = odds
        .filter((item: any) =>
          Number(item.market_id) === rule.marketId &&
          item.stopped !== true &&
          Number(item.value) > 1 &&
          rule.matches(item)
        )
        .map((item: any) => ({
          item,
          freshness: assessOddsFreshness(
            item.latest_bookmaker_update ?? null
          )
        }))
        .filter(entry =>
          entry.freshness.status === 'FRESH'
        )
        .sort((a, b) =>
          Number(b.item.value) - Number(a.item.value)
        );

      if (matchingOdds.length === 0) continue;

      const best = matchingOdds[0];

      results[market] = {
        bookmaker: best.item.bookmaker?.name ?? 'Unknown',
        decimalOdds: Number(best.item.value),
        updatedAt: best.item.latest_bookmaker_update ?? null,
        freshness: best.freshness,
        source: 'SPORTMONKS'
      };
    }

    return results;
  } catch (error) {
    console.error(
      `Odds lookup failed for fixture ${fixtureId}:`,
      error
    );

    return results;
  }
}
function weightedGoalAverage(
  matches: TeamMatch[],
  field: 'goalsFor' | 'goalsAgainst'
) {
  if (!matches.length) return 0;

  let weightedTotal = 0;
  let totalWeight = 0;

  matches.forEach((match, index) => {
    const weight = 1 / (1 + index * 0.08);
    weightedTotal += match[field] * weight;
    totalWeight += weight;
  });

  return Number((weightedTotal / totalWeight).toFixed(2));
}
async function analyseFixtureForBestPick(fixture: any) {
  if (!fixture.homeTeamId || !fixture.awayTeamId) {
    return null;
  }

  try {
        const [homeMatches, awayMatches] = await Promise.all([
      getTeamRecentMatches(String(fixture.homeTeamId), 50),
      getTeamRecentMatches(String(fixture.awayTeamId), 50)
    ]);
    const homeOverallMatches = homeMatches.slice(0, 10);
const awayOverallMatches = awayMatches.slice(0, 10);

const homeVenueMatches = homeMatches
  .filter(match => match.venue === 'HOME')
  .slice(0, 8);

const awayVenueMatches = awayMatches
  .filter(match => match.venue === 'AWAY')
  .slice(0, 8);

if (
  homeOverallMatches.length < 6 ||
  awayOverallMatches.length < 6 ||
  homeVenueMatches.length < 4 ||
  awayVenueMatches.length < 4
) {
  return null;
}

const homeStats = summarizeTeam(homeOverallMatches);
const awayStats = summarizeTeam(awayOverallMatches);

const homeVenueStats = summarizeTeam(homeVenueMatches);
const awayVenueStats = summarizeTeam(awayVenueMatches);

const homeGF = Number((
  weightedGoalAverage(homeVenueMatches, 'goalsFor') * 0.7 +
  weightedGoalAverage(homeOverallMatches, 'goalsFor') * 0.3
).toFixed(2));

const homeGA = Number((
  weightedGoalAverage(homeVenueMatches, 'goalsAgainst') * 0.7 +
  weightedGoalAverage(homeOverallMatches, 'goalsAgainst') * 0.3
).toFixed(2));

const awayGF = Number((
  weightedGoalAverage(awayVenueMatches, 'goalsFor') * 0.7 +
  weightedGoalAverage(awayOverallMatches, 'goalsFor') * 0.3
).toFixed(2));

const awayGA = Number((
  weightedGoalAverage(awayVenueMatches, 'goalsAgainst') * 0.7 +
  weightedGoalAverage(awayOverallMatches, 'goalsAgainst') * 0.3
).toFixed(2));
const match: Match = {
  id: fixture.id,
  competition: fixture.competition,
  kickoff: fixture.kickoff,
  home: fixture.home,
  away: fixture.away,
  status: fixture.status,
  score: null,
  homeForm: homeStats.form,
  awayForm: awayStats.form,
  homeGF,
  homeGA,
  awayGF,
  awayGA,
  dataLabel: 'DEMO'
};

const prediction = predictMatch(match);
    const candidates = getMarketCandidates(
      prediction.probabilities
    );

        const eligibleMarkets = candidates.filter(
      item => item.probability >= 65
    );

    if (eligibleMarkets.length === 0) {
      return null;
    }

    const oddsByMarket = await getBestAvailableMarketOdds(
      Number(fixture.id),
      eligibleMarkets.map(item => item.market),
      fixture.home,
      fixture.away
    );

    const evaluatedCandidates = eligibleMarkets
      .filter(item => {
        const odds = oddsByMarket[item.market];

        return (
          odds &&
          odds.freshness?.status === 'FRESH' &&
          Number.isFinite(odds.decimalOdds) &&
          odds.decimalOdds > 1
        );
      })
      .map(item => {
        const bookmakerOdds = oddsByMarket[item.market];

        const rawImpliedProbability =
          100 / bookmakerOdds.decimalOdds;

        const valueEdge = Number(
          (
            item.probability -
            rawImpliedProbability
          ).toFixed(1)
        );

        return {
          ...item,
          bookmakerOdds,
          valueEdge,
          rankingScore: valueEdge
        };
      })
      .filter(item => item.valueEdge > 0)
      .sort(
        (a, b) => b.rankingScore - a.rankingScore
      );

    const bestMarket = evaluatedCandidates[0];

    if (!bestMarket) {
      return null;
    }

    const bookmakerOdds = bestMarket.bookmakerOdds;

    const oddsComparison = {
      rawImpliedProbability: Number(
        (100 / bookmakerOdds.decimalOdds).toFixed(1)
      ),
      modelMinusImpliedPercentagePoints:
        bestMarket.valueEdge,
      method: 'RAW_IMPLIED_PROBABILITY_UNADJUSTED'
    };

    const valueEdge = bestMarket.valueEdge;

    const freshnessPenalty = 0;

    const rankingScore = bestMarket.rankingScore;
    

    const rankingBreakdown = {
      rawDifference: valueEdge,
      freshnessPenalty,
      finalScore: rankingScore,
      penaltyReason:
        freshnessPenalty === 5
          ? 'STALE_ODDS'
          : freshnessPenalty === 10
            ? 'FRESHNESS_UNAVAILABLE'
            : 'NONE',
      method: 'EXPERIMENTAL_RAW_IMPLIED_DIFFERENCE_MINUS_FRESHNESS_PENALTY'
    };

    const riskFlags: string[] = [];

if (bookmakerOdds?.freshness?.status === 'STALE') {
  riskFlags.push(
    'Bookmaker odds are older than 24 hours.'
  );
}

if (
  !bookmakerOdds ||
  bookmakerOdds.freshness?.status === 'UNAVAILABLE'
) {
  riskFlags.push(
    'Bookmaker odds freshness could not be verified.'
  );
}

    if (
      homeStats.matchesPlayed < 5 ||
      awayStats.matchesPlayed < 5
    ) {
      riskFlags.push(
        'One or both teams have fewer than five recent matches.'
      );
    }
    if (
      homeVenueStats.matchesPlayed < 5 ||
      awayVenueStats.matchesPlayed < 5
    ) {
      riskFlags.push(
        'One or both teams have fewer than five matches at the relevant venue.'
      );
     }
    riskFlags.push(
      'Model probabilities are not calibrated or backtested.'
    );

    riskFlags.push(
      'Confirmed lineups and injury information are not included.'
    );

    const reasons = [
  `${fixture.home} overall average goals scored: ${homeStats.averageGoalsScored}.`,
  `${fixture.away} overall average goals scored: ${awayStats.averageGoalsScored}.`,
  `${fixture.home} overall average goals conceded: ${homeStats.averageGoalsConceded}.`,
  `${fixture.away} overall average goals conceded: ${awayStats.averageGoalsConceded}.`,
  `${fixture.home} home-only average goals scored: ${homeVenueStats.averageGoalsScored}.`,
  `${fixture.home} home-only average goals conceded: ${homeVenueStats.averageGoalsConceded}.`,
  `${fixture.away} away-only average goals scored: ${awayVenueStats.averageGoalsScored}.`,
  `${fixture.away} away-only average goals conceded: ${awayVenueStats.averageGoalsConceded}.`,
  `Prediction uses 70% venue performance and 30% overall performance.`
];

    return {
      matchId: fixture.id,
      competition: fixture.competition,
      kickoff: fixture.kickoff,
            home: fixture.home,
      away: fixture.away,
      homeLogo: fixture.homeLogo || null,
      awayLogo: fixture.awayLogo || null,
      market: bestMarket.market,
      estimatedProbability: bestMarket.probability,
      valueEdge,
      rankingScore,
      rankingBreakdown,
      bookmakerOdds,
      oddsComparison,
      expectedGoals: prediction.expectedGoals,
      sampleSize: {
  home: homeStats.matchesPlayed,
  away: awayStats.matchesPlayed,
  homeOverall: homeOverallMatches.length,
  awayOverall: awayOverallMatches.length,
  homeVenue: homeVenueMatches.length,
  awayVenue: awayVenueMatches.length
},
      recentForm: {
  home: homeStats.form,
  away: awayStats.form,
  homeVenue: homeVenueStats.form,
  awayVenue: awayVenueStats.form
},
      reasons,
      riskFlags,
      model: prediction.model,
      modelStatus: 'ILLUSTRATIVE_NOT_VALIDATED'
    };
  } catch (error) {
    console.error(
      `Best Picks analysis failed for fixture ${fixture.id}:`,
      error
    );

    return null;
  }
}

// Automatically analyse and rank upcoming fixtures.
app.get('/api/best-picks', async (_req, res) => {
  if (
    bestPicksCache &&
    bestPicksCache.expiresAt > Date.now()
  ) {
    return res.json({
      ...bestPicksCache.payload,
      cached: true
    });
  }

  try {
    const allFixtures = await getSportmonksFixtures();

    const upcomingFixtures = allFixtures
      .filter((fixture: any) => {
        const kickoffTime = Date.parse(fixture.kickoff);

        return (
          fixture.homeTeamId &&
          fixture.awayTeamId &&
          Number.isFinite(kickoffTime) &&
          kickoffTime > Date.now()
        );
      })
      .slice(0, 12);

    const picks: any[] = [];

    for (let i = 0; i < upcomingFixtures.length; i += 2) {
      const batch = upcomingFixtures.slice(i, i + 2);

      const results = await Promise.all(
        batch.map(analyseFixtureForBestPick)
      );

      for (const result of results) {
        if (result) picks.push(result);
      }
    }

    picks.sort((a, b) => {
  const scoreA = a.rankingScore ?? -Infinity;
  const scoreB = b.rankingScore ?? -Infinity;

  if (scoreA !== scoreB) {
    return scoreB - scoreA;
  }

  return b.estimatedProbability - a.estimatedProbability;
});

        const eligiblePicks = picks.filter((pick: any) =>
      pick.rankingScore !== null &&
      pick.rankingScore > 0 &&
      pick.valueEdge !== null &&
      pick.valueEdge > 0 &&
      pick.bookmakerOdds?.freshness?.status === 'FRESH' &&
      Boolean(pick.oddsComparison)
    );

    const screening = {
      eligible: eligiblePicks.length,
      staleOdds: picks.filter((pick: any) =>
        pick.bookmakerOdds?.freshness?.status === 'STALE'
      ).length,
      insufficientMarketData: picks.filter((pick: any) =>
        !pick.bookmakerOdds ||
        !pick.oddsComparison ||
        pick.rankingScore === null ||
        pick.bookmakerOdds?.freshness?.status === 'UNAVAILABLE'
      ).length
    };

    const qualifiedPicks = eligiblePicks.slice(0, 10);

    const payload = {
      source: 'SPORTMONKS',
      engine: 'ELITE_MATCH_AI_100.0_BEST_PICKS',
      modelStatus: 'EXPERIMENTAL_NOT_VALIDATED',
      generatedAt: new Date().toISOString(),
      fixturesFound: allFixtures.length,
      fixturesAnalysed: upcomingFixtures.length,
      picksReturned: qualifiedPicks.length,
      minimumEstimatedProbability: 65,
      screening,
      picks: qualifiedPicks,
      notice:
        'Only picks with a positive experimental ranking score and fresh bookmaker odds are shown. These remain experimental estimates, not guaranteed outcomes or verified betting probabilities.'
    };

    let archive: {
      submitted: number;
      configured: boolean;
    } = {
      submitted: 0,
      configured: Boolean(
        process.env.SUPABASE_URL &&
        process.env.SUPABASE_SECRET_KEY
      )
    };

    try {
      archive = await savePicksToSupabase(payload.picks);
    } catch (archiveError) {
      console.error(
        'Supabase prediction archive error:',
        archiveError
      );
    }
if (payload.picks.length > 0) {
  await createDeviceNotifications(
    'ai_picks',
    'New ELITE MATCH AI Best Picks',
    `${payload.picks.length} experimental picks are available. Open the app to review them.`,
    {
      screen: 'best-picks',
      count: payload.picks.length
    },
    `ai-picks-${lagosDate(new Date())}`
  );
}
    const responsePayload = {
      ...payload,
      archive: {
        configured: archive.configured,
        submitted: archive.submitted
      }
    };

    bestPicksCache = {
      expiresAt: Date.now() + 15 * 60 * 1000,
      payload: responsePayload
    };

    return res.json({
      ...responsePayload,
      cached: false
    });
  } catch (error) {
    console.error('Automatic Best Picks error:', error);

    return res.status(502).json({
      source: 'SPORTMONKS',
      engine: 'ELITE_MATCH_AI_100.0_BEST_PICKS',
      error: 'Unable to generate Best Picks right now.',
      picks: [],
      notice:
        'The engine could not retrieve or analyse the required live data. No predictions have been invented.'
    });
  }
});

// Read-only inspection of confirmed full-time Sportmonks odds markets.
app.get('/api/fixture-odds/:fixtureId', async (req, res) => {
  try {
    const fixtureId = Number(req.params.fixtureId);

    if (!Number.isSafeInteger(fixtureId) || fixtureId <= 0) {
      return res.status(400).json({
        error: 'A valid fixture ID is required.'
      });
    }

    const url = new URL(
      `https://api.sportmonks.com/v3/football/odds/pre-match/fixtures/${fixtureId}`
    );

    url.searchParams.set('include', 'bookmaker;market;fixture');

    const odds = await sportmonksGet(url);

    if (!Array.isArray(odds)) {
      return res.status(502).json({
        source: 'SPORTMONKS',
        fixtureId,
        error: 'Unexpected odds response format.'
      });
    }

    const targetMarkets = new Set([80, 14, 1, 2, 6]);

    const records = odds
      .filter((item: any) =>
        targetMarkets.has(Number(item.market_id)) &&
        item.stopped !== true &&
        Number(item.value) > 1
      )
      .map((item: any) => ({
        marketId: Number(item.market_id),
        marketName: item.market?.name ?? 'Unknown',
        developerName: item.market?.developer_name ?? 'UNKNOWN',
        bookmakerName: item.bookmaker?.name ?? 'Unknown',
        label: item.label ?? null,
        name: item.name ?? null,
        originalLabel: item.original_label ?? null,
        decimalOdds: item.value ?? null,
        handicap: item.handicap ?? null,
        total: item.total ?? null,
        participants: item.participants ?? null,
        impliedProbability: item.probability ?? null,
        latestUpdate: item.latest_bookmaker_update ?? null
      }));

    const markets = [80, 14, 1, 2, 6].map(id => {
      const selected = records.filter(
        (item: any) => item.marketId === id
      );

      return {
        marketId: id,
        records: selected.length,
        bookmakers: [...new Set(
          selected.map((item: any) => item.bookmakerName)
        )]
      };
    });

    return res.json({
      source: 'SPORTMONKS',
      fixtureId,
      endpointAccess: 'SUCCESS',
      totalOddsRecords: odds.length,
      selectedMarketRecords: records.length,
      markets,
      records,
      notice:
        'Active full-time bookmaker odds. Implied probabilities are not verified AI probabilities. Read-only endpoint.'
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Unknown error';

    const statusMatch = message.match(/HTTP (\d{3})/);

    console.error('Sportmonks fixture odds failed:', message);

    return res.status(502).json({
      source: 'SPORTMONKS',
      fixtureId: req.params.fixtureId,
      endpointAccess: 'FAILED',
      upstreamStatus: statusMatch ? Number(statusMatch[1]) : null,
      error: 'Sportmonks odds request failed. Check server logs.'
    });
  }
});

// Get broadcasters for a specific fixture.
app.get('/api/fixture-broadcasts/:fixtureId', async (req, res) => {
  const { fixtureId } = req.params;

  if (
    !/^\d+$/.test(fixtureId) ||
    !Number.isSafeInteger(Number(fixtureId)) ||
    Number(fixtureId) <= 0
  ) {
    return res.status(400).json({
      error: 'A valid fixture ID is required.'
    });
  }

  if (!SPORTMONKS_TOKEN) {
    return res.status(503).json({
      source: 'SPORTMONKS',
      error: 'Sportmonks API token is not configured.'
    });
  }

  try {
    const url = new URL(
      `https://api.sportmonks.com/v3/football/tv-stations/fixtures/${fixtureId}`
    );

    url.searchParams.set('include', 'countries');

    const response = await fetch(url, {
      headers: {
        Authorization: SPORTMONKS_TOKEN,
        Accept: 'application/json'
      },
      signal: AbortSignal.timeout(12000)
    });

    if (!response.ok) {
      console.error(
        'Broadcaster request failed:',
        response.status
      );

      return res.status(502).json({
        source: 'SPORTMONKS',
        error: response.status === 429
          ? 'Sportmonks is temporarily rate-limiting requests. Please try again shortly.'
          : 'Unable to retrieve broadcaster information.'
      });
    }

    const result: any = await response.json();
    const data = result.data;

    if (!Array.isArray(data)) {
      throw new Error('Unexpected broadcaster response.');
    }

    const stations = data.map((station: any) => ({
      id: station.id,
      name: station.name,
      url: station.url || null,
      logo: station.image_path || null,
      countries: (station.countries || [])
  .map((country: any) => country.name)
  .filter(Boolean)
    }));

    return res.json({
      source: 'SPORTMONKS',
      fixtureId,
      available: stations.length > 0,
      stations
    });
  } catch (error) {
    console.error('Fixture broadcasters error:', error);

    return res.status(502).json({
      source: 'SPORTMONKS',
      error: 'Broadcaster request timed out or failed. Please try again.'
    });
  }
});

// Get real fixtures from Sportmonks.
app.get('/api/matches', async (_req, res) => {
  try {
    const matches = await getSportmonksFixtures();

    return res.json({
      source: 'SPORTMONKS',
      live: true,
      matches
    });
  } catch (error) {
    console.error('Sportmonks fixtures error:', error);

    return res.json({
      source: 'DEMO_DATA',
      live: false,
      warning: 'Real fixtures are temporarily unavailable.',
      matches: demoMatches
    });
  }
});

// Get fixtures currently in play from Sportmonks.
app.get('/api/live-matches', async (_req, res) => {
  try {
    const url = new URL(
      'https://api.sportmonks.com/v3/football/livescores/inplay'
    );

    url.searchParams.set(
      'include',
      'participants;league;state;scores'
    );

    const data = await sportmonksGet(url);

    if (!Array.isArray(data)) {
      throw new Error('Unexpected Sportmonks live response.');
    }

    return res.json({
      source: 'SPORTMONKS',
      live: true,
      matches: data.map(mapFixture)
    });
  } catch (error) {
    console.error('Sportmonks live matches error:', error);

    return res.status(503).json({
      source: 'SPORTMONKS',
      live: false,
      warning: 'Live match data is temporarily unavailable.',
      matches: []
    });
  }
});

// Get recent statistics for both teams.

// Get recent statistics for both teams.
app.get('/api/team-stats/:homeTeamId/:awayTeamId', async (req, res) => {
  const { homeTeamId, awayTeamId } = req.params;

  if (
    !/^\d+$/.test(homeTeamId) ||
    !/^\d+$/.test(awayTeamId) ||
    homeTeamId === awayTeamId
  ) {
    return res.status(400).json({
      error: 'Valid, different Sportmonks team IDs are required.'
    });
  }

  try {
    const [homeMatches, awayMatches] = await Promise.all([
      getTeamRecentMatches(homeTeamId, 50),
      getTeamRecentMatches(awayTeamId, 50)
    ]);

    const summarizeWindow = (matches: TeamMatch[]) => ({
      ...summarizeTeam(matches),
      sampleSize: matches.length,
      recentMatches: undefined
    });

    const summarizeWindows = (matches: TeamMatch[]) => ({
      last5: summarizeWindow(matches.slice(0, 5)),
      last10: summarizeWindow(matches.slice(0, 10)),
      last15: summarizeWindow(matches.slice(0, 15))
    });

    const buildFormAnalysis = (matches: TeamMatch[]) => ({
      overall: summarizeWindows(matches),
      homeOnly: summarizeWindows(
        matches.filter(match => match.venue === 'HOME')
      ),
      awayOnly: summarizeWindows(
        matches.filter(match => match.venue === 'AWAY')
      )
    });

    return res.json({
      source: 'SPORTMONKS',
      sampleSize: 5,

      // Keep these fields for existing app compatibility.
      home: summarizeTeam(homeMatches.slice(0, 5)),
      away: summarizeTeam(awayMatches.slice(0, 5)),

      // Expanded team form analysis.
      homeFormAnalysis: buildFormAnalysis(homeMatches),
      awayFormAnalysis: buildFormAnalysis(awayMatches),

      notice:
        'Statistics use available completed Sportmonks fixtures. Actual sample sizes may be lower than requested when data is unavailable.'
    });
  } catch (error) {
    console.error('Team statistics error:', error);

    return res.status(502).json({
      error: 'Unable to retrieve real team statistics right now.',
      source: 'SPORTMONKS'
    });
  }
});


// Get detailed fixture, player and match statistics.
app.get('/api/fixture-details/:fixtureId', async (req, res) => {
  const { fixtureId } = req.params;

  console.log('Received fixture ID:', JSON.stringify(fixtureId));

if (!fixtureId || !/^[0-9]+$/.test(String(fixtureId))) {
    return res.status(400).json({
      error: 'A valid Sportmonks fixture ID is required.'
    });
  }

  try {
    const url = new URL(
      `https://api.sportmonks.com/v3/football/fixtures/${fixtureId}`
    );

    url.searchParams.set(
      'include',
      'participants;league;state;scores;events.type;lineups.player;lineups.position;lineups.type;lineups.details.type;statistics.type'
    );

    const fixture = await sportmonksGet(url);

    if (!fixture || Array.isArray(fixture)) {
      return res.status(404).json({
        error: 'Fixture details were not found.',
        source: 'SPORTMONKS'
      });
    }

    return res.json({
      source: 'SPORTMONKS',
      fixture,
      notice:
        'Player lineups and statistics may be unavailable until Sportmonks receives the relevant match data.'
    });
  } catch (error) {
    console.error('Fixture details error:', error);

    return res.status(502).json({
      error: 'Unable to retrieve fixture details right now.',
      source: 'SPORTMONKS'
    });
  }
});

// Get a player's registered team records and transfer history.
app.get('/api/player-team-records/:playerId', async (req, res) => {
  const { playerId } = req.params;

  if (!/^\d+$/.test(playerId)) {
    return res.status(400).json({
      error: 'A valid Sportmonks player ID is required.'
    });
  }

  try {
    const url = new URL(
      `https://api.sportmonks.com/v3/football/players/${playerId}`
    );

    url.searchParams.set(
      'include',
      'teams.team;transfers'
    );

    const player = await sportmonksGet(url);

    if (!player || Array.isArray(player)) {
      return res.status(404).json({
        error: 'Player team records were not found.',
        source: 'SPORTMONKS'
      });
    }

    return res.json({
      source: 'SPORTMONKS',
      player,
      notice:
        'Team records and transfers are provider data. They must be checked against the fixture season before confirming a player.'
    });
  } catch (error) {
    console.error('Player team records error:', error);

    return res.status(502).json({
      error: 'Unable to retrieve player team records.',
      source: 'SPORTMONKS'
    });
  }
});
// Verify fixture-listed players against their registered club on match date.
app.get('/api/verify-fixture-players/:fixtureId', async (req, res) => {
  const { fixtureId } = req.params;

  if (!/^\d+$/.test(fixtureId)) {
    return res.status(400).json({
      error: 'A valid Sportmonks fixture ID is required.'
    });
  }

  try {
    const fixtureUrl = new URL(
      `https://api.sportmonks.com/v3/football/fixtures/${fixtureId}`
    );

    fixtureUrl.searchParams.set(
      'include',
      'participants;lineups.player'
    );

    const fixture = await sportmonksGet(fixtureUrl);

    if (!fixture || Array.isArray(fixture)) {
      return res.status(404).json({
        error: 'Fixture not found.',
        source: 'SPORTMONKS'
      });
    }

    const matchDate = String(fixture.starting_at || '').slice(0, 10);

    if (!matchDate) {
      return res.status(422).json({
        error: 'Fixture date is unavailable.'
      });
    }

    const lineups = fixture.lineups || [];
    const uniquePlayers = new Map();

    for (const item of lineups) {
      if (!item.player_id || !item.team_id) continue;

      const playerId = String(item.player_id);

      if (!uniquePlayers.has(playerId)) {
        uniquePlayers.set(playerId, {
          playerId,
          teamId: Number(item.team_id),
          playerName:
            item.player?.display_name ||
            item.player?.name ||
            item.player_name ||
            'Unknown player'
        });
      }
    }

    const players = Array.from(uniquePlayers.values());
    const results: Array<{
  playerId: string;
  playerName: string;
  fixtureTeamId: number;
  status: string;
  registeredTeam: string | null;
  reason: string;
}> = [];
    let nextIndex = 0;

    const worker = async () => {
      while (nextIndex < players.length) {
        const index = nextIndex++;
        const item = players[index];

        try {
          const playerUrl = new URL(
            `https://api.sportmonks.com/v3/football/players/${item.playerId}`
          );

          playerUrl.searchParams.set(
            'include',
            'teams.team;transfers'
          );

          const player = await sportmonksGet(playerUrl);
          const registrations: any[] = (player?.teams || []).filter(
  (record: any) =>
    record.team?.type === 'domestic' &&
    record.start &&
    record.team_id
);

          const activeRecords: any[] = registrations.filter((record: any) => {
  const started = String(record.start).slice(0, 10);
  const ended = record.end
    ? String(record.end).slice(0, 10)
    : null;

  return started <= matchDate &&
    (!ended || ended >= matchDate);
});
          const matchingRecord = activeRecords.find(
            record => Number(record.team_id) === item.teamId
          );

          let status = 'UNVERIFIED';
          let reason = 'No dated domestic club registration was available.';

          if (matchingRecord) {
            status = 'VERIFIED';
            reason = 'Club registration matches the fixture team on the match date.';
          } else if (activeRecords.length > 0) {
            status = 'MISMATCH';
            reason = 'Dated club registration points to a different team.';
          }

          results.push({
            playerId: item.playerId,
            playerName: item.playerName,
            fixtureTeamId: item.teamId,
            status,
            registeredTeam: matchingRecord?.team?.name ||
              activeRecords[0]?.team?.name ||
              null,
            reason
          });
        } catch (error) {
          results.push({
            playerId: item.playerId,
            playerName: item.playerName,
            fixtureTeamId: item.teamId,
            status: 'UNVERIFIED',
            registeredTeam: null,
            reason: 'Unable to retrieve player registration records.'
          });
        }
      }
    };

    await Promise.all(
      Array.from(
        { length: Math.min(4, players.length) },
        () => worker()
      )
    );

    const verified = results.filter(p => p.status === 'VERIFIED').length;
    const mismatches = results.filter(p => p.status === 'MISMATCH').length;
    const unverified = results.filter(p => p.status === 'UNVERIFIED').length;

  return res.json({
    source: 'SPORTMONKS',
    fixtureId,
    checkedAt: new Date().toISOString(),
    matchDate,
      totalChecked: results.length,
      verified,
      mismatches,
      unverified,
      players: results,
      notice: 'Registration verification does not confirm starting lineups or guarantee provider data accuracy.'
    });
  } catch (error) {
    console.error('Fixture player verification error:', error);

    return res.status(502).json({
      error: 'Unable to verify fixture players.',
      source: 'SPORTMONKS'
    });
  }
});
// Cache player season statistics for 24 hours.
const playerSeasonStatsCache = new Map<
  string,
  { data: any; expiresAt: number }
>();
// Get an individual player's season statistics.
app.get('/api/player-season-stats/:playerId/:seasonId', async (req, res) => {
  const { playerId, seasonId } = req.params;

  if (!/^\d+$/.test(playerId) || !/^\d+$/.test(seasonId)) {
    return res.status(400).json({
      error: 'Valid player and season IDs are required.'
    });
  }
const cacheKey = `${playerId}:${seasonId}`;
const cachedEntry = playerSeasonStatsCache.get(cacheKey);

if (cachedEntry && cachedEntry.expiresAt > Date.now()) {
  return res.json({
    ...cachedEntry.data,
    cached: true
  });
}

if (cachedEntry) {
  playerSeasonStatsCache.delete(cacheKey);
}
  try {
    const url = new URL(
      `https://api.sportmonks.com/v3/football/players/${playerId}`
    );

    url.searchParams.set(
      'include',
      'statistics.details.type'
    );

    url.searchParams.set(
      'filters',
      `playerStatisticSeasons:${seasonId}`
    );

    const player = await sportmonksGet(url);

    if (!player || Array.isArray(player)) {
      return res.status(404).json({
        error: 'Player statistics were not found.',
        source: 'SPORTMONKS'
      });
    }

    const responseData = {
  source: 'SPORTMONKS',
  player,
  seasonId
};

playerSeasonStatsCache.set(cacheKey, {
  data: responseData,
  expiresAt: Date.now() + 24 * 60 * 60 * 1000
});

return res.json(responseData);
  } catch (error) {
    console.error('Player season statistics error:', error);

    const message =
  error instanceof Error ? error.message : 'Unknown error';

const rateLimited = message.includes('HTTP 429');

return res.status(rateLimited ? 429 : 502).json({
  error: rateLimited
    ? 'Sportmonks rate limit reached. Please try again later.'
    : 'Unable to retrieve player season statistics.',
  source: 'SPORTMONKS'
});
  }
});

// Generate a prediction using real recent team statistics.
app.get('/api/analyze/:homeTeamId/:awayTeamId', async (req, res) => {
  const { homeTeamId, awayTeamId } = req.params;

  if (
    !/^\d+$/.test(homeTeamId) ||
    !/^\d+$/.test(awayTeamId) ||
    homeTeamId === awayTeamId
  ) {
    return res.status(400).json({
      error: 'Valid, different Sportmonks team IDs are required.'
    });
  }

  try {
    const [homeMatches, awayMatches] = await Promise.all([
      getTeamRecentMatches(homeTeamId),
      getTeamRecentMatches(awayTeamId)
    ]);

    const homeStats = summarizeTeam(homeMatches);
    const awayStats = summarizeTeam(awayMatches);

    if (
      homeStats.matchesPlayed < 3 ||
      awayStats.matchesPlayed < 3
    ) {
      return res.status(422).json({
        error: 'Not enough recent matches for a statistical estimate.',
        source: 'SPORTMONKS',
        home: homeStats,
        away: awayStats
      });
    }

    const match: Match = {
      id: 'sportmonks-analysis',
      competition: 'Real match analysis',
      kickoff: new Date().toISOString(),
      home: 'Home team',
      away: 'Away team',
      status: 'SCHEDULED',
      score: null,
      homeForm: homeStats.form,
      awayForm: awayStats.form,
            homeGF: homeStats.averageGoalsScored!,
      homeGA: homeStats.averageGoalsConceded!,
      awayGF: awayStats.averageGoalsScored!,
      awayGA: awayStats.averageGoalsConceded!,
      dataLabel: 'DEMO'
    };

    const prediction = predictMatch(match);

    return res.json({
      source: 'SPORTMONKS',
      live: true,
      sampleSize: {
        home: homeStats.matchesPlayed,
        away: awayStats.matchesPlayed
      },
      home: homeStats,
      away: awayStats,
      prediction,
      disclaimer:
        'Estimates based on recent completed matches. Not guaranteed betting outcomes.'
    });
  } catch (error) {
    console.error('Real match analysis error:', error);

    return res.status(502).json({
      error: 'Unable to generate real match analysis right now.',
      source: 'SPORTMONKS'
    });
  }
});


// 
// Read saved predictions and calculate performance without repeated daily copies.
app.get('/api/performance', async (_req, res) => {
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SECRET_KEY;

  if (!supabaseUrl || !supabaseKey) {
    return res.status(503).json({
      error: 'Prediction archive is not configured.',
      source: 'SUPABASE'
    });
  }

  try {
    const endpoint = new URL('/rest/v1/predictions', supabaseUrl);

    endpoint.searchParams.set(
      'select',
      'id,match_id,prediction_day,competition,kickoff,home_team,away_team,market,estimated_probability,status,actual_home_score,actual_away_score,created_at'
    );
    
endpoint.searchParams.set('order', 'created_at.desc');

// Read the complete prediction history in pages.
const pageSize = 1000;
const records: any[] = [];
let offset = 0;

while (true) {
  const response = await fetch(endpoint, {
    headers: {
      apikey: supabaseKey,
      Authorization: `Bearer ${supabaseKey}`,
      Range: `${offset}-${offset + pageSize - 1}`
    },
    signal: AbortSignal.timeout(15000)
  });

  if (!response.ok) {
    throw new Error(`Supabase read failed: HTTP ${response.status}`);
  }

  const page = await response.json();

  if (!Array.isArray(page)) {
    throw new Error('Supabase returned an invalid predictions response.');
  }

  records.push(...page);

  if (page.length < pageSize) {
    break;
  }

  offset += pageSize;
}
// Sort records from oldest to newest for consistent grouping.
const orderedRecords = [...records].sort(
  (a, b) =>
    new Date(a.created_at).getTime() -
    new Date(b.created_at).getTime()
);
    // Use the earliest saved copy for each match and market.
    
// Combine duplicate copies of the same match and market.
// Prefer a settled result over a pending copy.
// If statuses are equal, keep the newest saved copy.
const uniquePicks = new Map<string, any>();

for (const row of orderedRecords) {
  const key = `${row.match_id}:${row.market}`;
  const existing = uniquePicks.get(key);

  const isSettled = row.status === 'WON' || row.status === 'LOST';
  const existingIsSettled =
    existing?.status === 'WON' || existing?.status === 'LOST';

  if (
    !existing ||
    (isSettled && !existingIsSettled) ||
    (isSettled === existingIsSettled &&
      new Date(row.created_at).getTime() >
      new Date(existing.created_at).getTime())
  ) {
    uniquePicks.set(key, row);
  }
}

const performanceRecords = Array.from(uniquePicks.values());


const latestPicks = new Map<string, any>();

for (const row of orderedRecords) {
  const key = `${row.match_id}:${row.market}`;
  latestPicks.set(key, row);
}

const latestRecords = Array.from(latestPicks.values());

const dailyPicks = new Map<string, any>();

for (const row of orderedRecords) {
  const key = `${row.match_id}:${row.market}:${row.prediction_day}`;
  const existing = dailyPicks.get(key);

  const isSettled = row.status === 'WON' || row.status === 'LOST';
  const existingIsSettled =
    existing?.status === 'WON' || existing?.status === 'LOST';

  if (
    !existing ||
    (isSettled && !existingIsSettled) ||
    (isSettled === existingIsSettled &&
      new Date(row.created_at).getTime() >
      new Date(existing.created_at).getTime())
  ) {
    dailyPicks.set(key, row);
  }
}

const dailyRecords = Array.from(dailyPicks.values());

const won = performanceRecords.filter(
  (row: any) => row.status === 'WON'
).length;

const lost = performanceRecords.filter(
  (row: any) => row.status === 'LOST'
).length;

const pending = performanceRecords.filter(
  (row: any) => row.status === 'PENDING'
).length;

const settled = won + lost;

const dailyWon = dailyRecords.filter(
  (row: any) => row.status === 'WON'
).length;

const dailyLost = dailyRecords.filter(
  (row: any) => row.status === 'LOST'
).length;

const dailyPending = dailyRecords.filter(
  (row: any) => row.status === 'PENDING'
).length;

const dailySettled = dailyWon + dailyLost;

const latestWon = latestRecords.filter(
  (row: any) => row.status === 'WON'
).length;

const latestLost = latestRecords.filter(
  (row: any) => row.status === 'LOST'
).length;

const latestSettled = latestWon + latestLost;

// Enrich saved prediction cards with official Sportmonks team logos.
try {
  const fixtureIds = Array.from(
    new Set(
      [...performanceRecords, ...latestRecords]
        .map((row: any) => String(row.match_id))
        .filter((id: string) => /^\d+$/.test(id))
    )
  );

  const logoMap = new Map<string, any>();

  for (let i = 0; i < fixtureIds.length; i += 50) {
    const batch = fixtureIds.slice(i, i + 50);

    const fixtures = await sportmonksGet(
      new URL(
        `https://api.sportmonks.com/v3/football/fixtures/multi/${batch.join(',')}?include=participants`
      )
    );

    for (const fixture of fixtures) {
      const participants = fixture.participants || [];

      const home = participants.find(
        (team: any) => team.meta?.location === 'home'
      );

      const away = participants.find(
        (team: any) => team.meta?.location === 'away'
      );

      logoMap.set(String(fixture.id), {
        homeLogo: home?.image_path || null,
        awayLogo: away?.image_path || null
      });
    }
  }

  for (const row of [...performanceRecords, ...latestRecords]) {
    const logos = logoMap.get(String(row.match_id));

    if (logos) {
      row.homeLogo = logos.homeLogo;
      row.awayLogo = logos.awayLogo;
    }
  }
} catch (logoError) {
  console.error('Performance team logo enrichment error:', logoError);
}

return res.json({
  source: 'SUPABASE',
  total: performanceRecords.length,
  entries: records.length,
  pending,
  won,
  lost,
  settled,
  accuracy: settled > 0
    ? Number(((won / settled) * 100).toFixed(1))
    : null,
  dailyTotal: dailyRecords.length,
  dailyPending,
  dailyWon,
  dailyLost,
  dailySettled,
  dailyAccuracy: dailySettled > 0
    ? Number(((dailyWon / dailySettled) * 100).toFixed(1))
    : null,
  latestAccuracy: latestSettled > 0
    ? Number(((latestWon / latestSettled) * 100).toFixed(1))
    : null,
  latestRecords,
  records: performanceRecords
});
  } catch (error) {
    console.error('Supabase performance read error:', error);

    return res.status(502).json({
      error: 'Unable to load saved prediction records.',
      source: 'SUPABASE'
    });
  }
});

// Automatically settle predictions with verified full-time scores.
app.post('/api/settle-predictions', async (req, res) => {
  const settlementSecret = process.env.SETTLEMENT_CRON_SECRET;
  const suppliedSecret = req.headers['x-settlement-secret'];

  if (
    !settlementSecret ||
    typeof suppliedSecret !== 'string' ||
    suppliedSecret !== settlementSecret
  ) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SECRET_KEY;

  if (!supabaseUrl || !supabaseKey || !SPORTMONKS_TOKEN) {
    return res.status(500).json({
      error: 'Server configuration is incomplete.'
    });
  }

  try {
    const endpoint = new URL(`${supabaseUrl}/rest/v1/predictions`);

    endpoint.searchParams.set('select', 'id,match_id,market');
    endpoint.searchParams.set('status', 'eq.PENDING');
    endpoint.searchParams.append('kickoff', 'not.is.null');
    endpoint.searchParams.append(
      'kickoff',
      `lte.${new Date().toISOString()}`
    );
    endpoint.searchParams.set('order', 'kickoff.asc');
    endpoint.searchParams.set('limit', '50');

    const pendingResponse = await fetch(endpoint, {
      headers: {
        apikey: supabaseKey,
        Authorization: `Bearer ${supabaseKey}`
      },
      signal: AbortSignal.timeout(15000)
    });

    if (!pendingResponse.ok) {
      throw new Error('Could not read pending predictions.');
    }

    const pending = await pendingResponse.json();

    if (!pending.length) {
      return res.json({
        checked: 0,
        settled: 0,
        message: 'No pending predictions are ready for settlement.'
      });
    }
const ids = [
  ...new Set(
    pending
      .map((row: any) => String(row.match_id))
      .filter((id: string) => /^\d+$/.test(id))
  )
];

    if (!ids.length) {
      return res.json({
        checked: pending.length,
        settled: 0,
        message: 'No valid fixture IDs were found.'
      });
    }

    const fixtures = await sportmonksGet(
  new URL(
    `https://api.sportmonks.com/v3/football/fixtures/multi/${ids.join(',')}?include=state;scores`
  )
);

    let settled = 0;
    let skipped = 0;
    const results: any[] = [];

    for (const row of pending) {
      const fixture = fixtures.find(
        (item: any) => String(item.id) === String(row.match_id)
      );

      if (!fixture) {
        skipped++;
        continue;
      }

      const state = String(
        fixture.state?.developer_name || fixture.state?.name || ''
      ).toUpperCase();

      const completedStates = [
  'FT',
  'AET',
  'FT_PEN',
  'FINISHED',
  'FULL_TIME',
  'AFTER_EXTRA_TIME',
  'AFTER_PENALTIES'
];

if (!completedStates.includes(state)) {
        skipped++;
        continue;
      }

      const currentScores = (fixture.scores || []).filter(
        (item: any) => item.description === 'CURRENT'
      );

      const homeScore = currentScores.find(
        (item: any) => item.score?.participant === 'home'
      )?.score?.goals;

      const awayScore = currentScores.find(
        (item: any) => item.score?.participant === 'away'
      )?.score?.goals;

      if (
        !Number.isInteger(homeScore) ||
        !Number.isInteger(awayScore)
      ) {
        skipped++;
        continue;
      }

      const totalGoals = homeScore + awayScore;
      const market = String(row.market).trim().toLowerCase();

      let won: boolean | null = null;

      if (market === 'over 1.5 goals') won = totalGoals >= 2;
      else if (market === 'under 1.5 goals') won = totalGoals <= 1;
      else if (market === 'over 2.5 goals') won = totalGoals >= 3;
      else if (market === 'under 2.5 goals') won = totalGoals <= 2;
      else if (market === 'under 3.5 goals') won = totalGoals <= 3;
      else if (market === 'over 3.5 goals') won = totalGoals >= 4;
      else if (
        ['btts yes', 'btts - yes', 'both teams to score - yes'].includes(market)
      ) won = homeScore > 0 && awayScore > 0;
      else if (
        ['btts no', 'btts - no', 'both teams to score - no'].includes(market)
      ) won = homeScore === 0 || awayScore === 0;
      else if (['home or draw', '1x'].includes(market))
        won = homeScore >= awayScore;
      else if (['away or draw', 'x2'].includes(market))
        won = awayScore >= homeScore;
      else if (['home win', '1'].includes(market))
        won = homeScore > awayScore;
      else if (['draw', 'x'].includes(market))
        won = homeScore === awayScore;
      else if (['away win', '2'].includes(market))
        won = awayScore > homeScore;

      if (won === null) {
        skipped++;
        continue;
      }

      const updateUrl = new URL(
        `${supabaseUrl}/rest/v1/predictions`
      );

      updateUrl.searchParams.set('id', `eq.${row.id}`);
      updateUrl.searchParams.set('status', 'eq.PENDING');

      const updateResponse = await fetch(updateUrl, {
        method: 'PATCH',
        headers: {
          apikey: supabaseKey,
          Authorization: `Bearer ${supabaseKey}`,
          'Content-Type': 'application/json',
          Prefer: 'return=minimal'
        },
        body: JSON.stringify({
          status: won ? 'WON' : 'LOST',
          actual_home_score: homeScore,
          actual_away_score: awayScore
        }),
        signal: AbortSignal.timeout(15000)
      });

      if (!updateResponse.ok) {
        skipped++;
        continue;
      }

      settled++;

const settlementStatus = won ? 'WON' : 'LOST';

results.push({
  match_id: row.match_id,
  market: row.market,
  status: settlementStatus,
  score: `${homeScore}-${awayScore}`
});

    }

    return res.json({
      checked: pending.length,
      settled,
      skipped,
      results
    });
  } catch (error) {
    console.error('Prediction settlement error:', error);

    return res.status(502).json({
      error: 'Settlement could not be completed.'
    });
  }
});
// Demo predictions.
app.get('/api/predictions', (_req, res) => {
  res.json({
    source: 'DEMO_DATA',
    disclaimer:
      'Illustrative output using sample fixtures; not a live betting tip.',
    predictions: demoMatches.map(match => ({
      matchId: match.id,
      ...predictMatch(match)
    }))
  });
});

const schema = z.object({
  home: z.string().min(1).max(80),
  away: z.string().min(1).max(80),
  homeGoalsFor: z.number().min(0).max(8),
  homeGoalsAgainst: z.number().min(0).max(8),
  awayGoalsFor: z.number().min(0).max(8),
  awayGoalsAgainst: z.number().min(0).max(8)
});

// Analyze a match using manually supplied statistics.
app.post('/api/analyze', (req, res) => {
  const parsed = schema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({
      error: 'Invalid match inputs',
      details: parsed.error.flatten()
    });
  }

  const values = parsed.data;

  const match: Match = {
    id: 'custom',
    competition: 'Custom analysis',
    kickoff: new Date().toISOString(),
    home: values.home,
    away: values.away,
    status: 'SCHEDULED',
    score: null,
    homeForm: [],
    awayForm: [],
    homeGF: values.homeGoalsFor,
    homeGA: values.homeGoalsAgainst,
    awayGF: values.awayGoalsFor,
    awayGA: values.awayGoalsAgainst,
    dataLabel: 'DEMO'
  };

  return res.json({
    source: 'MODEL_FROM_USER_INPUT',
    ...predictMatch(match)
  });
});

// Monitor live matches and send one notification for each new goal.
const seenGoalEvents = new Set<string>();
let goalMonitorStarted = false;

async function checkLiveGoalEvents() {
  if (!SPORTMONKS_TOKEN) return;

  const url = new URL(
    'https://api.sportmonks.com/v3/football/livescores/inplay'
  );

  url.searchParams.set('include', 'participants;events');

  const fixtures = await sportmonksGet(url);

  if (!Array.isArray(fixtures)) {
    throw new Error('Unexpected Sportmonks live-score response.');
  }

  for (const fixture of fixtures) {
    const fixtureId = String(fixture.id);
    const participants = fixture.participants || [];
    const home = participants.find(
      (team: any) => team.meta?.location === 'home'
    );
    const away = participants.find(
      (team: any) => team.meta?.location === 'away'
    );

    const events = fixture.events || [];

    for (const event of events) {
      const eventType = Number(event.type_id);

      // Sportmonks: 14 = goal, 15 = own goal.
      if (![14, 15].includes(eventType) || !event.id) continue;

      const eventKey = `${fixtureId}-${event.id}`;

      // On first run, record existing goals without sending old alerts.
      if (!goalMonitorStarted) {
        seenGoalEvents.add(eventKey);
        continue;
      }

      if (seenGoalEvents.has(eventKey)) continue;

      seenGoalEvents.add(eventKey);

      const homeName = home?.name || 'Home';
      const awayName = away?.name || 'Away';
      const minute = event.minute
        ? `${event.minute}${event.extra_minute ? `+${event.extra_minute}` : ''}'`
        : 'Live';

      const player = event.player_name
        ? ` — ${event.player_name}`
        : '';

      const score = event.result || '';

      await createDeviceNotifications(
        'goals',
        'GOAL ALERT!',
        `${homeName} ${score} ${awayName} · ${minute}${player}`,
        {
          screen: 'matches',
          fixtureId,
          eventId: String(event.id),
          minute,
          score
        },
        `goal-${eventKey}`
      );

      console.log(`Goal alert processed: ${homeName} vs ${awayName}`);
    }
  }

  goalMonitorStarted = true;
}


async function runGoalMonitor() {
  let nextCheckDelay = 300000; // 5 minutes

  try {
    await checkLiveGoalEvents();
  } catch (error) {
    console.error('Live goal monitor error:', error);

    const isRateLimit =
      error instanceof Error &&
      error.name === 'SportmonksRateLimitError';

    if (isRateLimit) {
      nextCheckDelay = 300000; // 5 minutes after rate limit
      console.warn('Sportmonks rate limit reached. Goal monitor paused for 5 minutes.');
    }
  }

  setTimeout(runGoalMonitor, nextCheckDelay);
}

runGoalMonitor();

async function runPredictionSettlement() {
  const settlementSecret = process.env.SETTLEMENT_CRON_SECRET;

  try {
    if (!settlementSecret) {
      console.warn(
        'Prediction settlement monitor skipped: secret is missing.'
      );
      return;
    }

    const response = await fetch(
      `http://127.0.0.1:${PORT}/api/settle-predictions`,
      {
        method: 'POST',
        headers: {
          'x-settlement-secret': settlementSecret,
          Accept: 'application/json'
        },
        signal: AbortSignal.timeout(120000)
      }
    );

    const result = await response.text();

    if (!response.ok) {
      console.error(
        `Prediction settlement monitor failed (HTTP ${response.status}): ${result}`
      );
    } else {
      console.log('Prediction settlement monitor:', result);
    }
  } catch (error) {
    console.error('Prediction settlement monitor error:', error);
  } finally {
    setTimeout(runPredictionSettlement, 5 * 60 * 1000);
  }
}

setTimeout(runPredictionSettlement, 60 * 1000);

// Serve the built React frontend.
    
// Serve the built React frontend.
app.use(express.static(distPath));

app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) {
    return next();
  }

  res.sendFile(path.join(distPath, 'index.html'), error => {
    if (error) next(error);
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Elite Match AI API listening on port ${PORT}`);
});
