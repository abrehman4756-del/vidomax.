import express from 'express';
import http from 'http';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import multer from 'multer';
import { WebSocketServer, WebSocket } from 'ws';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

// Safe upload directories on disk
const UPLOADS_ROOT = path.resolve(process.cwd(), 'uploads');
const CHUNKS_DIR = path.join(UPLOADS_ROOT, 'chunks');
const VIDEOS_DIR = path.join(UPLOADS_ROOT, 'videos');
const IMAGES_DIR = path.join(UPLOADS_ROOT, 'images');
const SESSIONS_DIR = path.join(UPLOADS_ROOT, 'sessions');

for (const dir of [UPLOADS_ROOT, CHUNKS_DIR, VIDEOS_DIR, IMAGES_DIR, SESSIONS_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

const MAX_UPLOAD_BYTES = 500 * 1024 * 1024; // 500 MB
const MAX_CHUNK_BYTES = 12 * 1024 * 1024; // 12 MB
const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;

const ALLOWED_VIDEO_MIMES = new Map<string, string>([
  ['video/mp4', '.mp4'],
  ['video/webm', '.webm'],
  ['video/quicktime', '.mov'],
  ['video/x-matroska', '.mkv'],
  ['video/ogg', '.ogv'],
  ['video/3gpp', '.3gp'],
]);

const ALLOWED_IMAGE_MIMES = new Map<string, string>([
  ['image/jpeg', '.jpg'],
  ['image/jpg', '.jpg'],
  ['image/png', '.png'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
]);

interface UploadSession {
  uploadId: string;
  mediaId: string;
  fileName: string;
  mimeType: string;
  ext: string;
  totalSize: number;
  chunkSize: number;
  totalChunks: number;
  uploadedChunks: number[];
  ownerId: string;
  createdAt: string;
}

interface MediaMeta {
  mediaId: string;
  fileName: string;
  storedName: string;
  mimeType: string;
  fileSize: number;
  ownerId: string;
  createdAt: string;
}

function isSafeId(id: string): boolean {
  return SAFE_ID_RE.test(id);
}

function safeResolve(baseDir: string, fileName: string): string | null {
  const resolved = path.resolve(baseDir, fileName);
  if (!resolved.startsWith(baseDir + path.sep)) return null;
  return resolved;
}

function getSessionPath(uploadId: string): string | null {
  if (!isSafeId(uploadId)) return null;
  return safeResolve(SESSIONS_DIR, `${uploadId}.json`);
}

function getMediaMetaPath(mediaId: string): string | null {
  if (!isSafeId(mediaId)) return null;
  return safeResolve(VIDEOS_DIR, `${mediaId}.meta.json`);
}

function readJsonFile<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as T;
  } catch {
    return null;
  }
}

function sanitizeDownloadName(name: string, ext: string): string {
  const base = name.replace(/[^a-zA-Z0-9._ -]/g, '_').trim().slice(0, 80) || 'vidomax-video';
  return base.toLowerCase().endsWith(ext) ? base : `${base}${ext}`;
}

function findImageFile(imageId: string): { filePath: string; mimeType: string } | null {
  if (!isSafeId(imageId)) return null;
  for (const [mime, ext] of ALLOWED_IMAGE_MIMES.entries()) {
    const candidate = safeResolve(IMAGES_DIR, `${imageId}${ext}`);
    if (candidate && fs.existsSync(candidate)) {
      return { filePath: candidate, mimeType: mime };
    }
  }
  return null;
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '2mb' }));

// Configure multer for safe thumbnail/banner/avatar uploads
const imageStorage = multer.memoryStorage();
const uploadImage = multer({
  storage: imageStorage,
  limits: { fileSize: MAX_IMAGE_BYTES },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_IMAGE_MIMES.has(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Only JPEG, PNG, WebP, or GIF images are allowed.'));
    }
  },
});

// Health endpoint
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'vidomax-server', timestamp: new Date().toISOString() });
});

// Initialize a resumable chunked video upload
app.post('/api/uploads/init', (req, res) => {
  const { fileName, mimeType, totalSize, chunkSize, ownerId } = req.body ?? {};
  const normalizedMime = typeof mimeType === 'string' ? mimeType.split(';')[0].trim().toLowerCase() : '';
  const ext = ALLOWED_VIDEO_MIMES.get(normalizedMime);
  if (!ext) {
    res.status(400).json({ error: `Unsupported video format: ${normalizedMime || 'unknown'}` });
    return;
  }
  const sizeNum = Number(totalSize);
  if (!Number.isFinite(sizeNum) || sizeNum <= 0 || sizeNum > MAX_UPLOAD_BYTES) {
    res.status(400).json({ error: `File size must be between 1 byte and ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB.` });
    return;
  }
  const safeChunkSize = Math.min(Math.max(Number(chunkSize) || 1024 * 1024, 64 * 1024), MAX_CHUNK_BYTES);
  const totalChunks = Math.ceil(sizeNum / safeChunkSize);
  const uploadId = `up_${crypto.randomBytes(10).toString('hex')}`;
  const mediaId = `vm_${crypto.randomBytes(10).toString('hex')}`;
  const session: UploadSession = {
    uploadId,
    mediaId,
    fileName: typeof fileName === 'string' ? fileName.slice(0, 180) : `video${ext}`,
    mimeType: normalizedMime,
    ext,
    totalSize: sizeNum,
    chunkSize: safeChunkSize,
    totalChunks,
    uploadedChunks: [],
    ownerId: typeof ownerId === 'string' ? ownerId.slice(0, 128) : 'anonymous',
    createdAt: new Date().toISOString(),
  };

  const sessionPath = getSessionPath(uploadId)!;
  const chunkDir = safeResolve(CHUNKS_DIR, uploadId)!;
  fs.mkdirSync(chunkDir, { recursive: true });
  fs.writeFileSync(sessionPath, JSON.stringify(session, null, 2));

  res.status(201).json({
    uploadId,
    mediaId,
    chunkSize: safeChunkSize,
    totalChunks,
    uploadedChunks: [],
  });
});

// Check upload session status (for resume)
app.get('/api/uploads/:uploadId/status', (req, res) => {
  const sessionPath = getSessionPath(req.params.uploadId);
  if (!sessionPath) {
    res.status(400).json({ error: 'Invalid uploadId' });
    return;
  }
  const session = readJsonFile<UploadSession>(sessionPath);
  if (!session) {
    res.status(404).json({ error: 'Upload session not found' });
    return;
  }
  res.json({
    uploadId: session.uploadId,
    mediaId: session.mediaId,
    totalChunks: session.totalChunks,
    uploadedChunks: session.uploadedChunks,
    totalSize: session.totalSize,
  });
});

// Upload a single raw binary chunk
app.put(
  '/api/uploads/:uploadId/chunk',
  express.raw({ type: 'application/octet-stream', limit: '15mb' }),
  (req, res) => {
    const uploadId = req.params.uploadId;
    const sessionPath = getSessionPath(uploadId);
    if (!sessionPath) {
      res.status(400).json({ error: 'Invalid uploadId' });
      return;
    }
    const session = readJsonFile<UploadSession>(sessionPath);
    if (!session) {
      res.status(404).json({ error: 'Upload session not found' });
      return;
    }
    const chunkIndex = Number(req.query.index);
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= session.totalChunks) {
      res.status(400).json({ error: 'Invalid chunk index' });
      return;
    }
    const buf = req.body;
    if (!Buffer.isBuffer(buf) || buf.length === 0) {
      res.status(400).json({ error: 'Empty chunk payload' });
      return;
    }

    const chunkDir = safeResolve(CHUNKS_DIR, uploadId)!;
    const chunkPath = safeResolve(chunkDir, `chunk_${chunkIndex}`);
    if (!chunkPath) {
      res.status(400).json({ error: 'Invalid chunk path' });
      return;
    }
    fs.writeFileSync(chunkPath, buf);

    if (!session.uploadedChunks.includes(chunkIndex)) {
      session.uploadedChunks.push(chunkIndex);
      session.uploadedChunks.sort((a, b) => a - b);
      fs.writeFileSync(sessionPath, JSON.stringify(session, null, 2));
    }

    res.json({
      uploadId,
      chunkIndex,
      receivedBytes: buf.length,
      uploadedChunks: session.uploadedChunks,
      totalChunks: session.totalChunks,
    });
  }
);

// Complete upload: verify all chunks and assemble video file
app.post('/api/uploads/:uploadId/complete', async (req, res) => {
  const uploadId = req.params.uploadId;
  const sessionPath = getSessionPath(uploadId);
  if (!sessionPath) {
    res.status(400).json({ error: 'Invalid uploadId' });
    return;
  }
  const session = readJsonFile<UploadSession>(sessionPath);
  if (!session) {
    res.status(404).json({ error: 'Upload session not found' });
    return;
  }

  for (let i = 0; i < session.totalChunks; i++) {
    if (!session.uploadedChunks.includes(i)) {
      res.status(400).json({ error: `Missing chunk ${i}. Please resume upload.`, uploadedChunks: session.uploadedChunks });
      return;
    }
  }

  const chunkDir = safeResolve(CHUNKS_DIR, uploadId)!;
  const storedName = `${session.mediaId}${session.ext}`;
  const outputPath = safeResolve(VIDEOS_DIR, storedName)!;
  const writeStream = fs.createWriteStream(outputPath);

  try {
    for (let i = 0; i < session.totalChunks; i++) {
      const chunkPath = safeResolve(chunkDir, `chunk_${i}`)!;
      await new Promise<void>((resolve, reject) => {
        const readStream = fs.createReadStream(chunkPath);
        readStream.on('error', reject);
        readStream.on('end', () => resolve());
        readStream.pipe(writeStream, { end: false });
      });
    }
    await new Promise<void>((resolve, reject) => {
      writeStream.end((err?: Error | null) => (err ? reject(err) : resolve()));
    });

    const stat = fs.statSync(outputPath);
    const meta: MediaMeta = {
      mediaId: session.mediaId,
      fileName: session.fileName,
      storedName,
      mimeType: session.mimeType,
      fileSize: stat.size,
      ownerId: session.ownerId,
      createdAt: new Date().toISOString(),
    };
    fs.writeFileSync(getMediaMetaPath(session.mediaId)!, JSON.stringify(meta, null, 2));

    // Clean temporary chunks & session
    fs.rmSync(chunkDir, { recursive: true, force: true });
    fs.rmSync(sessionPath, { force: true });

    res.json({
      mediaId: meta.mediaId,
      streamUrl: `/api/media/stream/${meta.mediaId}`,
      downloadUrl: `/api/media/download/${meta.mediaId}`,
      fileSize: meta.fileSize,
      mimeType: meta.mimeType,
      fileName: meta.fileName,
    });
  } catch (err) {
    writeStream.destroy();
    fs.rmSync(outputPath, { force: true });
    console.error('Upload assembly error:', err);
    res.status(500).json({ error: 'Failed to assemble uploaded video file.' });
  }
});

// Cancel upload session and delete chunks
app.delete('/api/uploads/:uploadId', (req, res) => {
  const uploadId = req.params.uploadId;
  const sessionPath = getSessionPath(uploadId);
  if (!sessionPath) {
    res.status(400).json({ error: 'Invalid uploadId' });
    return;
  }
  const chunkDir = safeResolve(CHUNKS_DIR, uploadId)!;
  fs.rmSync(chunkDir, { recursive: true, force: true });
  fs.rmSync(sessionPath, { force: true });
  res.json({ cancelled: true });
});

// Upload thumbnail, avatar, banner, or community post image
app.post('/api/media/thumbnail', uploadImage.single('image'), (req, res) => {
  if (!req.file) {
    res.status(400).json({ error: 'No image file provided.' });
    return;
  }
  const ext = ALLOWED_IMAGE_MIMES.get(req.file.mimetype);
  if (!ext) {
    res.status(400).json({ error: 'Unsupported image format.' });
    return;
  }
  const imageId = `img_${crypto.randomBytes(10).toString('hex')}`;
  const filePath = safeResolve(IMAGES_DIR, `${imageId}${ext}`)!;
  fs.writeFileSync(filePath, req.file.buffer);
  res.status(201).json({
    imageId,
    url: `/api/media/image/${imageId}`,
    size: req.file.size,
    mimeType: req.file.mimetype,
  });
});

// Serve uploaded images safely
app.get('/api/media/image/:imageId', (req, res) => {
  const found = findImageFile(req.params.imageId);
  if (!found) {
    res.status(404).json({ error: 'Image not found' });
    return;
  }
  res.setHeader('Content-Type', found.mimeType);
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  fs.createReadStream(found.filePath).pipe(res);
});

// Helper for HTTP byte-range streaming & resumable downloads
function serveVideoWithRange(req: express.Request, res: express.Response, asAttachment: boolean) {
  const metaPath = getMediaMetaPath(req.params.mediaId);
  if (!metaPath) {
    res.status(400).json({ error: 'Invalid mediaId' });
    return;
  }
  const meta = readJsonFile<MediaMeta>(metaPath);
  if (!meta) {
    res.status(404).json({ error: 'Media not found' });
    return;
  }
  const filePath = safeResolve(VIDEOS_DIR, meta.storedName);
  if (!filePath || !fs.existsSync(filePath)) {
    res.status(404).json({ error: 'Media file missing on disk' });
    return;
  }

  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const rangeHeader = req.headers.range;
  const ext = path.extname(meta.storedName) || '.mp4';

  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', meta.mimeType);
  if (asAttachment) {
    const safeName = sanitizeDownloadName(meta.fileName, ext);
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
  }

  if (rangeHeader) {
    const match = /bytes=(\d+)-(\d*)/.exec(rangeHeader);
    if (!match) {
      res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
      return;
    }
    const start = Number(match[1]);
    const end = match[2] ? Math.min(Number(match[2]), fileSize - 1) : fileSize - 1;
    if (start >= fileSize || start > end) {
      res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
      return;
    }
    const chunkSize = end - start + 1;
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
    res.setHeader('Content-Length', String(chunkSize));
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.status(200);
    res.setHeader('Content-Length', String(fileSize));
    fs.createReadStream(filePath).pipe(res);
  }
}

app.get('/api/media/stream/:mediaId', (req, res) => serveVideoWithRange(req, res, false));
app.get('/api/media/download/:mediaId', (req, res) => serveVideoWithRange(req, res, true));

// Delete media file from disk
app.delete('/api/media/:mediaId', (req, res) => {
  const metaPath = getMediaMetaPath(req.params.mediaId);
  if (!metaPath) {
    res.status(400).json({ error: 'Invalid mediaId' });
    return;
  }
  const meta = readJsonFile<MediaMeta>(metaPath);
  if (!meta) {
    res.json({ deleted: false });
    return;
  }
  const filePath = safeResolve(VIDEOS_DIR, meta.storedName);
  if (filePath) fs.rmSync(filePath, { force: true });
  fs.rmSync(metaPath, { force: true });
  res.json({ deleted: true });
});

// Storage summary endpoint
app.get('/api/media/storage-stats', (_req, res) => {
  let videoBytes = 0;
  let videoCount = 0;
  let imageBytes = 0;
  let imageCount = 0;
  try {
    for (const f of fs.readdirSync(VIDEOS_DIR)) {
      if (f.endsWith('.meta.json')) continue;
      videoBytes += fs.statSync(path.join(VIDEOS_DIR, f)).size;
      videoCount++;
    }
    for (const f of fs.readdirSync(IMAGES_DIR)) {
      imageBytes += fs.statSync(path.join(IMAGES_DIR, f)).size;
      imageCount++;
    }
  } catch {
    // ignore read error
  }
  res.json({ videoBytes, videoCount, imageBytes, imageCount });
});

// ============================================================
// YouTube Data API v3 Secure Proxy Endpoints
// Never downloads/proxies YouTube video bytes or exposes secrets.
// ============================================================
const YT_API_BASE = 'https://www.googleapis.com/youtube/v3';
const YT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const YT_VIDEO_ID_RE = /^[a-zA-Z0-9_-]{6,20}$/;

function parseIsoDurationToSec(iso?: string): number {
  if (!iso || typeof iso !== 'string') return 0;
  const match = /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(iso);
  if (!match) return 0;
  const h = Number(match[1] || 0);
  const m = Number(match[2] || 0);
  const s = Number(match[3] || 0);
  return h * 3600 + m * 60 + s;
}

function extractBearerToken(req: express.Request): string | null {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  return token.length > 10 ? token : null;
}

function pickYtThumbnail(thumbnails?: Record<string, { url?: string }>): string {
  if (!thumbnails) return '';
  return (
    thumbnails.maxres?.url ||
    thumbnails.standard?.url ||
    thumbnails.high?.url ||
    thumbnails.medium?.url ||
    thumbnails.default?.url ||
    ''
  );
}

interface YtFetchResult {
  ok: boolean;
  status: number;
  data?: Record<string, unknown>;
  error?: string;
  code?: string;
}

async function fetchYouTubeApi(
  endpoint: string,
  params: Record<string, string>,
  options: { bearerToken?: string | null; allowApiKey?: boolean }
): Promise<YtFetchResult> {
  const allowedEndpoints = new Set(['channels', 'playlistItems', 'playlists', 'search', 'videos']);
  if (!allowedEndpoints.has(endpoint)) {
    return { ok: false, status: 400, error: 'Unsupported YouTube API endpoint.' };
  }

  const url = new URL(`${YT_API_BASE}/${endpoint}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '') url.searchParams.set(k, v);
  }

  const headers: Record<string, string> = { Accept: 'application/json' };
  const serverApiKey = (process.env.YOUTUBE_API_KEY || '').trim();

  if (options.bearerToken) {
    headers.Authorization = `Bearer ${options.bearerToken}`;
  } else if (options.allowApiKey && serverApiKey) {
    url.searchParams.set('key', serverApiKey);
  } else if (options.allowApiKey) {
    return {
      ok: false,
      status: 401,
      code: 'AUTH_REQUIRED',
      error: 'Connect your YouTube account or configure YOUTUBE_API_KEY on the server to browse YouTube videos.',
    };
  } else {
    return {
      ok: false,
      status: 401,
      code: 'OAUTH_REQUIRED',
      error: 'Please connect your YouTube account via Google sign-in first.',
    };
  }

  try {
    const resp = await fetch(url.toString(), { headers });
    const body = (await resp.json().catch(() => ({}))) as {
      error?: {
        message?: string;
        errors?: Array<{ reason?: string; message?: string }>;
      };
      [key: string]: unknown;
    };

    if (!resp.ok) {
      const reason = body?.error?.errors?.[0]?.reason || '';
      const rawMsg = body?.error?.message || `YouTube API returned status ${resp.status}`;
      let friendly = rawMsg;
      if (resp.status === 401 || reason === 'authError') {
        friendly = 'Your Google YouTube session expired. Please reconnect your YouTube account.';
      } else if (reason === 'accessNotConfigured' || rawMsg.toLowerCase().includes('has not been used in project') || rawMsg.toLowerCase().includes('disabled')) {
        friendly = 'YouTube Data API v3 is not enabled for this Google Cloud project yet. Enable it in Google Cloud Console and retry.';
      } else if (reason === 'quotaExceeded' || reason === 'dailyLimitExceeded') {
        friendly = 'YouTube Data API daily quota exceeded. Please try again later.';
      } else if (reason === 'insufficientPermissions' || reason === 'forbidden') {
        friendly = 'Permission denied. Reconnect your YouTube account and grant read-only YouTube access.';
      } else if (reason === 'channelNotFound') {
        friendly = 'No YouTube channel was found for this Google account.';
      }
      return { ok: false, status: resp.status, error: friendly, code: reason || `HTTP_${resp.status}` };
    }
    return { ok: true, status: 200, data: body as Record<string, unknown> };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      code: 'NETWORK_ERROR',
      error: err instanceof Error ? `Unable to reach YouTube API: ${err.message}` : 'Unable to reach YouTube API.',
    };
  }
}

interface RawYtVideoItem {
  id?: string;
  snippet?: {
    title?: string;
    description?: string;
    thumbnails?: Record<string, { url?: string }>;
    channelId?: string;
    channelTitle?: string;
    publishedAt?: string;
    tags?: string[];
    categoryId?: string;
  };
  contentDetails?: { duration?: string };
  statistics?: { viewCount?: string; likeCount?: string };
  status?: { embeddable?: boolean; privacyStatus?: string };
}

function mapYtVideoDetail(v: RawYtVideoItem) {
  const id = String(v.id || '');
  return {
    youtubeVideoId: id,
    title: String(v.snippet?.title || 'Untitled YouTube Video').slice(0, 140),
    description: String(v.snippet?.description || '').slice(0, 5000),
    thumbnailUrl: pickYtThumbnail(v.snippet?.thumbnails),
    channelId: String(v.snippet?.channelId || ''),
    channelTitle: String(v.snippet?.channelTitle || 'YouTube Creator').slice(0, 80),
    publishedAt: String(v.snippet?.publishedAt || new Date().toISOString()),
    durationSec: parseIsoDurationToSec(v.contentDetails?.duration),
    tags: Array.isArray(v.snippet?.tags) ? v.snippet!.tags!.slice(0, 30).map((t) => String(t).slice(0, 40)) : [],
    categoryId: v.snippet?.categoryId ? String(v.snippet.categoryId) : undefined,
    viewCount: Number(v.statistics?.viewCount || 0) || 0,
    likeCount: Number(v.statistics?.likeCount || 0) || 0,
    embeddable: v.status?.embeddable !== false,
    privacyStatus: v.status?.privacyStatus ? String(v.status.privacyStatus) : undefined,
    youtubeUrl: `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`,
  };
}

function readPublicFirebaseConfig(): { projectId: string; hasOAuthClientId: boolean; authDomain: string } {
  try {
    const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (!fs.existsSync(cfgPath)) return { projectId: '', hasOAuthClientId: false, authDomain: '' };
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
      projectId?: string;
      oAuthClientId?: string;
      authDomain?: string;
    };
    return {
      projectId: typeof parsed.projectId === 'string' ? parsed.projectId : '',
      hasOAuthClientId: Boolean(parsed.oAuthClientId && parsed.oAuthClientId.trim().length > 0),
      authDomain: typeof parsed.authDomain === 'string' ? parsed.authDomain : '',
    };
  } catch {
    return { projectId: '', hasOAuthClientId: false, authDomain: '' };
  }
}

function checkStorageWritable(): boolean {
  try {
    fs.accessSync(VIDEOS_DIR, fs.constants.R_OK | fs.constants.W_OK);
    fs.accessSync(IMAGES_DIR, fs.constants.R_OK | fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

app.get('/api/youtube/status', (_req, res) => {
  const fb = readPublicFirebaseConfig();
  res.json({
    apiKeyConfigured: Boolean((process.env.YOUTUBE_API_KEY || '').trim()),
    oauthClientSupported: fb.hasOAuthClientId,
    projectId: fb.projectId,
    authDomain: fb.authDomain,
    scope: 'https://www.googleapis.com/auth/youtube.readonly',
    storageWritable: checkStorageWritable(),
    proxyReady: true,
    checkedAt: new Date().toISOString(),
  });
});

app.get('/api/youtube/test', async (req, res) => {
  const bearerToken = extractBearerToken(req);
  const hasApiKey = Boolean((process.env.YOUTUBE_API_KEY || '').trim());

  if (!bearerToken && !hasApiKey) {
    res.json({
      tested: false,
      ok: false,
      mode: 'none',
      code: 'AUTH_REQUIRED',
      error: 'No active YouTube OAuth session or server YOUTUBE_API_KEY is configured yet.',
      checkedAt: new Date().toISOString(),
    });
    return;
  }

  if (bearerToken) {
    const result = await fetchYouTubeApi(
      'channels',
      { part: 'id,snippet', mine: 'true' },
      { bearerToken }
    );
    if (!result.ok) {
      res.status(result.status === 401 ? 401 : 200).json({
        tested: true,
        ok: false,
        mode: 'oauth',
        code: result.code || `HTTP_${result.status}`,
        error: result.error,
        checkedAt: new Date().toISOString(),
      });
      return;
    }
    const items = Array.isArray(result.data?.items)
      ? (result.data!.items as Array<{ id?: string; snippet?: { title?: string } }>)
      : [];
    const first = items[0];
    res.json({
      tested: true,
      ok: true,
      mode: 'oauth',
      channelFound: Boolean(first),
      channelTitle: first?.snippet?.title || null,
      checkedAt: new Date().toISOString(),
    });
    return;
  }

  // Test optional server-side YOUTUBE_API_KEY without exposing it
  const keyResult = await fetchYouTubeApi(
    'videos',
    { part: 'id', id: 'dQw4w9WgXcQ' },
    { allowApiKey: true }
  );
  if (!keyResult.ok) {
    res.json({
      tested: true,
      ok: false,
      mode: 'api_key',
      code: keyResult.code || `HTTP_${keyResult.status}`,
      error: keyResult.error,
      checkedAt: new Date().toISOString(),
    });
    return;
  }
  res.json({
    tested: true,
    ok: true,
    mode: 'api_key',
    checkedAt: new Date().toISOString(),
  });
});

app.get('/api/youtube/channel', async (req, res) => {
  const bearerToken = extractBearerToken(req);
  if (!bearerToken) {
    res.status(401).json({ error: 'Please connect your YouTube account first.', code: 'OAUTH_REQUIRED' });
    return;
  }
  const result = await fetchYouTubeApi(
    'channels',
    { part: 'snippet,contentDetails,statistics', mine: 'true' },
    { bearerToken }
  );
  if (!result.ok) {
    res.status(result.status).json({ error: result.error, code: result.code });
    return;
  }
  const items = Array.isArray(result.data?.items) ? (result.data!.items as Array<Record<string, unknown>>) : [];
  if (items.length === 0) {
    res.json({ channel: null });
    return;
  }
  const ch = items[0] as {
    id?: string;
    snippet?: { title?: string; customUrl?: string; description?: string; thumbnails?: Record<string, { url?: string }>; publishedAt?: string };
    contentDetails?: { relatedPlaylists?: { uploads?: string } };
    statistics?: { subscriberCount?: string; videoCount?: string; viewCount?: string };
  };
  res.json({
    channel: {
      id: String(ch.id || ''),
      title: String(ch.snippet?.title || 'YouTube Channel'),
      customUrl: ch.snippet?.customUrl ? String(ch.snippet.customUrl) : undefined,
      description: String(ch.snippet?.description || ''),
      thumbnailUrl: pickYtThumbnail(ch.snippet?.thumbnails),
      uploadsPlaylistId: ch.contentDetails?.relatedPlaylists?.uploads || undefined,
      subscriberCount: Number(ch.statistics?.subscriberCount || 0) || 0,
      videoCount: Number(ch.statistics?.videoCount || 0) || 0,
      viewCount: Number(ch.statistics?.viewCount || 0) || 0,
      publishedAt: ch.snippet?.publishedAt ? String(ch.snippet.publishedAt) : undefined,
    },
  });
});

app.get('/api/youtube/playlists', async (req, res) => {
  const bearerToken = extractBearerToken(req);
  if (!bearerToken) {
    res.status(401).json({ error: 'Please connect your YouTube account first.', code: 'OAUTH_REQUIRED' });
    return;
  }
  const pageToken = typeof req.query.pageToken === 'string' && /^[a-zA-Z0-9_-]{1,120}$/.test(req.query.pageToken) ? req.query.pageToken : '';
  const result = await fetchYouTubeApi(
    'playlists',
    { part: 'snippet,contentDetails,status', mine: 'true', maxResults: '25', pageToken },
    { bearerToken }
  );
  if (!result.ok) {
    res.status(result.status).json({ error: result.error, code: result.code });
    return;
  }
  const items = Array.isArray(result.data?.items)
    ? (result.data!.items as Array<{
        id?: string;
        snippet?: { title?: string; description?: string; thumbnails?: Record<string, { url?: string }>; publishedAt?: string };
        contentDetails?: { itemCount?: number };
        status?: { privacyStatus?: string };
      }>)
    : [];
  res.json({
    playlists: items.map((pl) => ({
      id: String(pl.id || ''),
      title: String(pl.snippet?.title || 'Untitled Playlist'),
      description: String(pl.snippet?.description || ''),
      thumbnailUrl: pickYtThumbnail(pl.snippet?.thumbnails),
      itemCount: Number(pl.contentDetails?.itemCount || 0) || 0,
      privacyStatus: pl.status?.privacyStatus ? String(pl.status.privacyStatus) : undefined,
      publishedAt: pl.snippet?.publishedAt ? String(pl.snippet.publishedAt) : undefined,
    })),
    nextPageToken: typeof result.data?.nextPageToken === 'string' ? result.data.nextPageToken : null,
  });
});

app.get('/api/youtube/uploads', async (req, res) => {
  const bearerToken = extractBearerToken(req);
  const playlistId = typeof req.query.playlistId === 'string' ? req.query.playlistId.trim() : '';
  if (!playlistId || !YT_ID_RE.test(playlistId)) {
    res.status(400).json({ error: 'Valid playlistId is required.' });
    return;
  }
  const pageToken = typeof req.query.pageToken === 'string' && /^[a-zA-Z0-9_-]{1,120}$/.test(req.query.pageToken) ? req.query.pageToken : '';

  const plResult = await fetchYouTubeApi(
    'playlistItems',
    { part: 'snippet,contentDetails', playlistId, maxResults: '25', pageToken },
    { bearerToken, allowApiKey: true }
  );
  if (!plResult.ok) {
    res.status(plResult.status).json({ error: plResult.error, code: plResult.code });
    return;
  }
  const plItems = Array.isArray(plResult.data?.items)
    ? (plResult.data!.items as Array<{ contentDetails?: { videoId?: string } }>)
    : [];
  const videoIds = plItems
    .map((item) => item.contentDetails?.videoId || '')
    .filter((id) => YT_VIDEO_ID_RE.test(id));

  if (videoIds.length === 0) {
    res.json({
      videos: [],
      nextPageToken: typeof plResult.data?.nextPageToken === 'string' ? plResult.data.nextPageToken : null,
    });
    return;
  }

  const vidResult = await fetchYouTubeApi(
    'videos',
    { part: 'snippet,contentDetails,statistics,status', id: videoIds.join(',') },
    { bearerToken, allowApiKey: true }
  );
  if (!vidResult.ok) {
    res.status(vidResult.status).json({ error: vidResult.error, code: vidResult.code });
    return;
  }
  const rawVideos = Array.isArray(vidResult.data?.items) ? (vidResult.data!.items as RawYtVideoItem[]) : [];
  res.json({
    videos: rawVideos.map(mapYtVideoDetail),
    nextPageToken: typeof plResult.data?.nextPageToken === 'string' ? plResult.data.nextPageToken : null,
  });
});

app.get('/api/youtube/search', async (req, res) => {
  const bearerToken = extractBearerToken(req);
  const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 120) : '';
  if (!q) {
    res.status(400).json({ error: 'Search query is required.' });
    return;
  }
  const pageToken = typeof req.query.pageToken === 'string' && /^[a-zA-Z0-9_-]{1,120}$/.test(req.query.pageToken) ? req.query.pageToken : '';

  const searchResult = await fetchYouTubeApi(
    'search',
    { part: 'snippet', type: 'video', q, maxResults: '20', pageToken, safeSearch: 'moderate' },
    { bearerToken, allowApiKey: true }
  );
  if (!searchResult.ok) {
    res.status(searchResult.status).json({ error: searchResult.error, code: searchResult.code });
    return;
  }
  const sItems = Array.isArray(searchResult.data?.items)
    ? (searchResult.data!.items as Array<{ id?: { videoId?: string } }>)
    : [];
  const videoIds = sItems
    .map((item) => item.id?.videoId || '')
    .filter((id) => YT_VIDEO_ID_RE.test(id));

  if (videoIds.length === 0) {
    res.json({
      videos: [],
      nextPageToken: typeof searchResult.data?.nextPageToken === 'string' ? searchResult.data.nextPageToken : null,
    });
    return;
  }

  const vidResult = await fetchYouTubeApi(
    'videos',
    { part: 'snippet,contentDetails,statistics,status', id: videoIds.join(',') },
    { bearerToken, allowApiKey: true }
  );
  if (!vidResult.ok) {
    res.status(vidResult.status).json({ error: vidResult.error, code: vidResult.code });
    return;
  }
  const rawVideos = Array.isArray(vidResult.data?.items) ? (vidResult.data!.items as RawYtVideoItem[]) : [];
  res.json({
    videos: rawVideos.map(mapYtVideoDetail),
    nextPageToken: typeof searchResult.data?.nextPageToken === 'string' ? searchResult.data.nextPageToken : null,
  });
});

app.get('/api/youtube/video/:videoId', async (req, res) => {
  const videoId = req.params.videoId || '';
  if (!YT_VIDEO_ID_RE.test(videoId)) {
    res.status(400).json({ error: 'Invalid YouTube video ID.' });
    return;
  }
  const bearerToken = extractBearerToken(req);
  const vidResult = await fetchYouTubeApi(
    'videos',
    { part: 'snippet,contentDetails,statistics,status', id: videoId },
    { bearerToken, allowApiKey: true }
  );
  if (!vidResult.ok) {
    res.status(vidResult.status).json({ error: vidResult.error, code: vidResult.code });
    return;
  }
  const rawVideos = Array.isArray(vidResult.data?.items) ? (vidResult.data!.items as RawYtVideoItem[]) : [];
  res.json({ video: rawVideos.length > 0 ? mapYtVideoDetail(rawVideos[0]) : null });
});

// Multer error handler
app.use((err: Error, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err instanceof multer.MulterError || err?.message?.includes('Only JPEG')) {
    res.status(400).json({ error: err.message });
    return;
  }
  next(err);
});

// Create HTTP server & attach real-time WebSocket server
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

interface ChatMsg {
  id: string;
  roomId: string;
  userId: string;
  userName: string;
  userAvatar?: string;
  isHost?: boolean;
  text: string;
  timestamp: string;
}

interface WsClientMeta {
  ws: WebSocket;
  roomId: string | null;
  userId: string;
  userName: string;
}

const roomClients = new Map<string, Set<WsClientMeta>>();
const roomHistory = new Map<string, ChatMsg[]>();
const userSockets = new Map<string, Set<WsClientMeta>>();

function broadcastRoom(roomId: string, payload: unknown) {
  const clients = roomClients.get(roomId);
  if (!clients) return;
  const serialized = JSON.stringify(payload);
  for (const client of clients) {
    if (client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(serialized);
    }
  }
}

function broadcastPresence(roomId: string) {
  const count = roomClients.get(roomId)?.size ?? 0;
  broadcastRoom(roomId, { type: 'presence:count', roomId, count });
}

wss.on('connection', (ws) => {
  const meta: WsClientMeta = {
    ws,
    roomId: null,
    userId: 'guest',
    userName: 'Viewer',
  };

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(String(raw));
      if (!msg || typeof msg.type !== 'string') return;

      if (msg.type === 'auth:identify' && typeof msg.userId === 'string') {
        if (meta.userId !== 'guest') {
          userSockets.get(meta.userId)?.delete(meta);
        }
        meta.userId = msg.userId.slice(0, 128);
        meta.userName = typeof msg.userName === 'string' ? msg.userName.slice(0, 80) : 'Viewer';
        if (!userSockets.has(meta.userId)) userSockets.set(meta.userId, new Set());
        userSockets.get(meta.userId)!.add(meta);
        return;
      }

      if (msg.type === 'room:join' && typeof msg.roomId === 'string' && isSafeId(msg.roomId)) {
        const targetRoom: string = msg.roomId;
        if (meta.roomId) {
          roomClients.get(meta.roomId)?.delete(meta);
          broadcastPresence(meta.roomId);
        }
        meta.roomId = targetRoom;
        if (!roomClients.has(targetRoom)) roomClients.set(targetRoom, new Set());
        roomClients.get(targetRoom)!.add(meta);

        const history = roomHistory.get(targetRoom) ?? [];
        ws.send(JSON.stringify({ type: 'room:init', roomId: targetRoom, history, count: roomClients.get(targetRoom)!.size }));
        broadcastPresence(targetRoom);
        return;
      }

      if (msg.type === 'room:leave' && meta.roomId) {
        roomClients.get(meta.roomId)?.delete(meta);
        broadcastPresence(meta.roomId);
        meta.roomId = null;
        return;
      }

      if (msg.type === 'chat:send' && meta.roomId && typeof msg.text === 'string') {
        const cleanText = msg.text.trim().slice(0, 400);
        if (!cleanText) return;
        const msgId = typeof msg.id === 'string' && isSafeId(msg.id)
          ? msg.id
          : `msg_${crypto.randomBytes(6).toString('hex')}`;
        const history = roomHistory.get(meta.roomId) ?? [];
        if (history.some((m) => m.id === msgId)) return; // idempotent guard

        const chatMsg: ChatMsg = {
          id: msgId,
          roomId: meta.roomId,
          userId: meta.userId,
          userName: typeof msg.userName === 'string' ? msg.userName.slice(0, 80) : meta.userName,
          userAvatar: typeof msg.userAvatar === 'string' ? msg.userAvatar.slice(0, 500) : '',
          isHost: Boolean(msg.isHost),
          text: cleanText,
          timestamp: new Date().toISOString(),
        };
        history.push(chatMsg);
        if (history.length > 100) history.shift();
        roomHistory.set(meta.roomId, history);
        broadcastRoom(meta.roomId, { type: 'chat:message', message: chatMsg });
        return;
      }

      if (msg.type === 'chat:delete' && meta.roomId && typeof msg.messageId === 'string') {
        const history = roomHistory.get(meta.roomId) ?? [];
        const next = history.filter((m) => m.id !== msg.messageId);
        roomHistory.set(meta.roomId, next);
        broadcastRoom(meta.roomId, { type: 'chat:deleted', roomId: meta.roomId, messageId: msg.messageId });
        return;
      }

      if (msg.type === 'stream:ended' && meta.roomId) {
        broadcastRoom(meta.roomId, { type: 'stream:ended', roomId: meta.roomId });
        return;
      }

      if (msg.type === 'notification:push' && typeof msg.recipientId === 'string') {
        const targets = userSockets.get(msg.recipientId);
        if (targets) {
          const payload = JSON.stringify({ type: 'notification:new', notification: msg.notification ?? null });
          for (const t of targets) {
            if (t.ws.readyState === WebSocket.OPEN) t.ws.send(payload);
          }
        }
      }
    } catch {
      // ignore malformed messages
    }
  });

  ws.on('close', () => {
    if (meta.roomId) {
      roomClients.get(meta.roomId)?.delete(meta);
      broadcastPresence(meta.roomId);
    }
    if (meta.userId !== 'guest') {
      userSockets.get(meta.userId)?.delete(meta);
    }
  });
});

async function start() {
  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    const srcAssets = path.resolve(process.cwd(), 'src/assets');
    if (fs.existsSync(srcAssets)) {
      app.use('/src/assets', express.static(srcAssets));
    }
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`VidoMax server listening on http://localhost:${PORT}`);
  });
}

start().catch((err) => {
  console.error('Failed to start VidoMax server:', err);
  process.exit(1);
});
