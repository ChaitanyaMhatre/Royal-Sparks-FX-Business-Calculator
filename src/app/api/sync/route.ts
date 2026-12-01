import { NextRequest, NextResponse } from 'next/server';
import { put, list } from '@vercel/blob';
import seedBackupData from '@/lib/seedBackup.json';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const BLOB_PATH = 'royal-sparks-fx-state.json';
const KV_STATE_KEY = 'royal_sparks_fx_state_v1';

// Cache blob URL in warm serverless memory to avoid redundant list() calls on reads
let cachedBlobUrl: string | null = null;

const NO_CACHE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0',
  Pragma: 'no-cache',
  Expires: '0',
};

function getRedisConfig() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (url && token) {
    return { url: url.replace(/\/$/, ''), token };
  }
  return null;
}

async function readFromRedis(cfg: { url: string; token: string }) {
  const res = await fetch(cfg.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(['GET', KV_STATE_KEY]),
    cache: 'no-store',
  });
  if (!res.ok) {
    throw new Error(`Redis GET failed (HTTP ${res.status})`);
  }
  const json = await res.json();
  if (json.error) {
    throw new Error(json.error);
  }
  if (!json.result) return null;
  return typeof json.result === 'string' ? JSON.parse(json.result) : json.result;
}

async function writeToRedis(cfg: { url: string; token: string }, payload: unknown) {
  const res = await fetch(cfg.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(['SET', KV_STATE_KEY, JSON.stringify(payload)]),
    cache: 'no-store',
  });
  if (!res.ok) {
    throw new Error(`Redis SET failed (HTTP ${res.status})`);
  }
  const json = await res.json();
  if (json.error) {
    throw new Error(json.error);
  }
}

// GET: Fetch centralized cloud state for all devices (phone, laptop, iPad, etc.)
export async function GET() {
  try {
    // 1. Prefer Upstash/Vercel KV Redis if configured
    const redisCfg = getRedisConfig();
    if (redisCfg) {
      const redisData = await readFromRedis(redisCfg);
      if (!redisData) {
        return NextResponse.json(
          {
            success: true,
            data: seedBackupData,
            backend: 'redis',
            message: 'Initialized Redis state from verified backup.',
          },
          { headers: NO_CACHE_HEADERS }
        );
      }
      return NextResponse.json(
        {
          success: true,
          data: redisData,
          backend: 'redis',
          updatedAt: redisData.lastUpdated || new Date().toISOString(),
        },
        { headers: NO_CACHE_HEADERS }
      );
    }

    // 2. Fallback to Vercel Blob if configured
    if (!process.env.BLOB_READ_WRITE_TOKEN) {
      return NextResponse.json(
        {
          success: true,
          data: seedBackupData,
          fallback: true,
          message: 'Cloud storage token not configured. Using device storage.',
        },
        { headers: NO_CACHE_HEADERS }
      );
    }

    let blobUrl = cachedBlobUrl;
    let uploadedAt: string | Date = new Date().toISOString();

    if (!blobUrl) {
      const { blobs } = await list({ prefix: BLOB_PATH });
      const targetBlob = blobs.find((b) => b.pathname === BLOB_PATH) || blobs[0];
      if (!targetBlob) {
        return NextResponse.json(
          {
            success: true,
            data: seedBackupData,
            fallback: true,
            message: 'Initial state served from verified backup.',
          },
          { headers: NO_CACHE_HEADERS }
        );
      }
      blobUrl = targetBlob.url;
      cachedBlobUrl = blobUrl;
      uploadedAt = targetBlob.uploadedAt;
    }

    const fetchBlob = async (urlToRead: string) => {
      const freshUrl = urlToRead.includes('?')
        ? `${urlToRead}&t=${Date.now()}`
        : `${urlToRead}?t=${Date.now()}`;
      return fetch(freshUrl, {
        cache: 'no-store',
        headers: {
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          Pragma: 'no-cache',
        },
      });
    };

    let res = await fetchBlob(blobUrl);

    // Retry once via list() if cached URL became stale
    if (res.status === 404) {
      cachedBlobUrl = null;
      const { blobs } = await list({ prefix: BLOB_PATH });
      const targetBlob = blobs.find((b) => b.pathname === BLOB_PATH) || blobs[0];
      if (targetBlob) {
        cachedBlobUrl = targetBlob.url;
        uploadedAt = targetBlob.uploadedAt;
        res = await fetchBlob(targetBlob.url);
      }
    }

    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      const isSuspended =
        res.status === 403 ||
        bodyText.toLowerCase().includes('suspended') ||
        bodyText.toLowerCase().includes('blocked');

      console.warn(`Cloud blob read failed (HTTP ${res.status}): ${bodyText}`);
      return NextResponse.json(
        {
          success: true,
          data: seedBackupData,
          url: '',
          updatedAt: new Date().toISOString(),
          fallback: true,
          cloudSuspended: isSuspended,
          message: isSuspended
            ? 'Cloud storage store is suspended. Changes are saved locally until cloud storage is restored.'
            : `Failed to read cloud blob (HTTP ${res.status})`,
        },
        { headers: NO_CACHE_HEADERS }
      );
    }

    const cloudData = await res.json();
    return NextResponse.json(
      {
        success: true,
        data: cloudData,
        backend: 'blob',
        url: blobUrl,
        updatedAt: uploadedAt,
      },
      { headers: NO_CACHE_HEADERS }
    );
  } catch (error: any) {
    const errMsg = error?.message || 'Internal error';
    const isSuspended =
      errMsg.toLowerCase().includes('suspended') ||
      errMsg.toLowerCase().includes('blocked') ||
      errMsg.toLowerCase().includes('forbidden');

    console.error('Error reading centralized cloud state, serving verified backup:', errMsg);
    return NextResponse.json(
      {
        success: true,
        data: seedBackupData,
        fallback: true,
        cloudSuspended: isSuspended,
        message: isSuspended
          ? 'Vercel Blob store is suspended. Changes are saved locally on this device.'
          : errMsg,
      },
      { headers: NO_CACHE_HEADERS }
    );
  }
}

// POST: Save centralized cloud state from any device
export async function POST(req: NextRequest) {
  try {
    const body = await req.json();

    const payload = {
      events: body.events || [],
      cashTransactions: body.cashTransactions || [],
      openingBalance: Number(body.openingBalance) || 0,
      inventory: body.inventory || [],
      activityLogs: body.activityLogs || [],
      lastUpdated: new Date().toISOString(),
      updatedBy: body.user || 'Royal Sparks Member',
    };

    // 1. Prefer Upstash/Vercel KV Redis if configured
    const redisCfg = getRedisConfig();
    if (redisCfg) {
      await writeToRedis(redisCfg, payload);
      return NextResponse.json({
        success: true,
        backend: 'redis',
        updatedAt: payload.lastUpdated,
      });
    }

    // 2. Fallback to Vercel Blob
    if (!process.env.BLOB_READ_WRITE_TOKEN) {
      return NextResponse.json(
        {
          success: false,
          message: 'Cloud storage token not configured. Saved locally on this device.',
        },
        { status: 503 }
      );
    }

    const blob = await put(BLOB_PATH, JSON.stringify(payload), {
      access: 'public',
      addRandomSuffix: false,
      allowOverwrite: true,
      contentType: 'application/json',
      cacheControlMaxAge: 0,
    });

    cachedBlobUrl = blob.url;

    return NextResponse.json({
      success: true,
      backend: 'blob',
      url: blob.url,
      updatedAt: payload.lastUpdated,
    });
  } catch (error: any) {
    const errMsg = error?.message || 'Failed to persist state';
    const isSuspended =
      errMsg.toLowerCase().includes('suspended') ||
      errMsg.toLowerCase().includes('blocked');

    console.error('Error saving centralized cloud state:', errMsg);
    return NextResponse.json(
      {
        success: false,
        cloudSuspended: isSuspended,
        error: errMsg,
      },
      { status: isSuspended ? 503 : 500 }
    );
  }
}
