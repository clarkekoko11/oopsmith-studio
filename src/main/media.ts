// Puts a rendered Short on a public HTTPS address, because Buffer fetches videos by URL at publish time.
// Two hosts, as Buffer's docs suggest: Cloudinary (signed upload) or Cloudflare R2 (S3 API + public bucket URL).
import { createHash, createHmac } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, openAsBlob, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

export interface HostSettings {
  mediaHost: 'cloudinary' | 'r2';
  cloudinaryCloud: string;
  cloudinaryKey: string;
  r2Account: string;
  r2Bucket: string;
  r2KeyId: string;
  /** public base URL of the bucket, e.g. https://pub-xxxx.r2.dev or https://media.example.com */
  r2PublicBase: string;
}

/** Upload and return the public URL. `key` is a stable name like oopsmith/RS-0003_v2.mp4 */
export async function hostVideo(h: HostSettings, secret: string, file: string, key: string): Promise<string> {
  return h.mediaHost === 'r2' ? r2Put(h, secret, file, key) : cloudinaryUpload(h, secret, file, key);
}

async function cloudinaryUpload(h: HostSettings, apiSecret: string, file: string, key: string): Promise<string> {
  if (!h.cloudinaryCloud || !h.cloudinaryKey || !apiSecret) throw new Error('Cloudinary is not fully set up (cloud name, API key, API secret).');
  const publicId = key.replace(/\.mp4$/i, '');
  const timestamp = Math.floor(Date.now() / 1000);
  // signature = sha1 of the sorted params (except file, api_key, resource_type) + API secret
  const params: Record<string, string> = { overwrite: 'true', public_id: publicId, timestamp: String(timestamp) };
  const toSign = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('&');
  const signature = createHash('sha1').update(toSign + apiSecret).digest('hex');
  const form = new FormData();
  form.append('file', await openAsBlob(file), basename(file));
  for (const [k, v] of Object.entries(params)) form.append(k, v);
  form.append('api_key', h.cloudinaryKey);
  form.append('signature', signature);
  const base = process.env.OOPSMITH_CLOUDINARY_BASE ?? 'https://api.cloudinary.com';
  const r = await fetch(`${base}/v1_1/${encodeURIComponent(h.cloudinaryCloud)}/video/upload`, { method: 'POST', body: form });
  const j = (await r.json().catch(() => ({}))) as { secure_url?: string; error?: { message?: string } };
  if (!r.ok || !j.secure_url) throw new Error(`Cloudinary upload failed: ${j.error?.message ?? `HTTP ${r.status}`}`);
  return j.secure_url;
}

const sha256 = (d: string | Buffer) => createHash('sha256').update(d).digest('hex');
const hmac = (k: Buffer | string, d: string) => createHmac('sha256', k).update(d).digest();

async function r2Put(h: HostSettings, secret: string, file: string, key: string): Promise<string> {
  if (!h.r2Account || !h.r2Bucket || !h.r2KeyId || !secret || !h.r2PublicBase) throw new Error('Cloudflare R2 is not fully set up (account ID, bucket, access key, secret, public URL).');
  const host = process.env.OOPSMITH_R2_HOST ?? `${h.r2Account}.r2.cloudflarestorage.com`;
  const path = `/${h.r2Bucket}/${key.split('/').map(encodeURIComponent).join('/')}`;
  const body = readFileSync(file);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const day = amzDate.slice(0, 8);
  const region = 'auto';
  const payloadHash = 'UNSIGNED-PAYLOAD';
  const headers: Record<string, string> = { host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate, 'content-type': 'video/mp4' };
  const signed = Object.keys(headers).sort();
  const canonical = ['PUT', path, '', signed.map((k) => `${k}:${headers[k]}\n`).join(''), signed.join(';'), payloadHash].join('\n');
  const scope = `${day}/${region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  const kSign = hmac(hmac(hmac(hmac(`AWS4${secret}`, day), region), 's3'), 'aws4_request');
  const sig = createHmac('sha256', kSign).update(stringToSign).digest('hex');
  const auth = `AWS4-HMAC-SHA256 Credential=${h.r2KeyId}/${scope}, SignedHeaders=${signed.join(';')}, Signature=${sig}`;
  const proto = process.env.OOPSMITH_R2_HOST ? 'http' : 'https';
  const r = await fetch(`${proto}://${host}${path}`, {
    method: 'PUT',
    headers: { ...headers, authorization: auth, 'content-length': String(body.length) },
    body,
  });
  if (!r.ok) throw new Error(`R2 upload failed: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  return `${h.r2PublicBase.replace(/\/+$/, '')}/${key.split('/').map(encodeURIComponent).join('/')}`;
}

/**
 * Delete a hosted video once Buffer has posted it (Buffer downloads the file at posting time, so the host copy is
 * no longer needed). Keeps Cloudinary's free storage from filling up. Returns false if it wasn't ours to delete.
 */
export async function removeHosted(h: HostSettings, secret: string, url: string): Promise<boolean> {
  if (!url || !secret) return false;
  if (/res\.cloudinary\.com|cloudinary/.test(url) && h.cloudinaryCloud && h.cloudinaryKey) {
    // https://res.cloudinary.com/<cloud>/video/upload/v123/oopsmith/RS-0009_v1.mp4 -> oopsmith/RS-0009_v1
    const m = /\/video\/upload\/(?:[^/]+,[^/]*\/)*(?:v\d+\/)?(.+?)(?:\.\w+)?$/.exec(new URL(url).pathname);
    if (!m) return false;
    const params: Record<string, string> = { invalidate: 'true', public_id: decodeURIComponent(m[1]), timestamp: String(Math.floor(Date.now() / 1000)) };
    const toSign = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('&');
    const form = new FormData();
    for (const [k, v] of Object.entries(params)) form.append(k, v);
    form.append('api_key', h.cloudinaryKey);
    form.append('signature', createHash('sha1').update(toSign + secret).digest('hex'));
    const base = process.env.OOPSMITH_CLOUDINARY_BASE ?? 'https://api.cloudinary.com';
    const r = await fetch(`${base}/v1_1/${encodeURIComponent(h.cloudinaryCloud)}/video/destroy`, { method: 'POST', body: form });
    const j = (await r.json().catch(() => ({}))) as { result?: string; error?: { message?: string } };
    if (!r.ok || (j.result !== 'ok' && j.result !== 'not found')) throw new Error(`Cloudinary delete failed: ${j.error?.message ?? j.result ?? `HTTP ${r.status}`}`);
    return true;
  }
  const pub = h.r2PublicBase.replace(/\/+$/, '');
  if (pub && url.startsWith(pub + '/') && h.r2Account && h.r2Bucket && h.r2KeyId) {
    const key = url.slice(pub.length + 1).split('/').map(decodeURIComponent).join('/');
    const r = await r2Request(h, secret, 'DELETE', key);
    if (!r.ok && r.status !== 404) throw new Error(`R2 delete failed: HTTP ${r.status}`);
    return true;
  }
  return false;
}

/** A signed request for one object in the R2 bucket (no body). */
function r2Request(h: HostSettings, secret: string, method: 'DELETE', key: string): Promise<Response> {
  const host = process.env.OOPSMITH_R2_HOST ?? `${h.r2Account}.r2.cloudflarestorage.com`;
  const path = `/${h.r2Bucket}/${key.split('/').map(encodeURIComponent).join('/')}`;
  const amzDate = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const day = amzDate.slice(0, 8);
  const payloadHash = sha256('');
  const headers: Record<string, string> = { host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  const signed = Object.keys(headers).sort();
  const canonical = [method, path, '', signed.map((k) => `${k}:${headers[k]}\n`).join(''), signed.join(';'), payloadHash].join('\n');
  const scope = `${day}/auto/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  const kSign = hmac(hmac(hmac(hmac(`AWS4${secret}`, day), 'auto'), 's3'), 'aws4_request');
  const sig = createHmac('sha256', kSign).update(stringToSign).digest('hex');
  const auth = `AWS4-HMAC-SHA256 Credential=${h.r2KeyId}/${scope}, SignedHeaders=${signed.join(';')}, Signature=${sig}`;
  const proto = process.env.OOPSMITH_R2_HOST ? 'http' : 'https';
  return fetch(`${proto}://${host}${path}`, { method, headers: { ...headers, authorization: auth } });
}

/** Cloudinary's free plan refuses videos over 100 MB: stay safely under it. */
export const CLOUDINARY_MAX = 95 * 1024 * 1024;

/**
 * A copy of the video small enough for the host (only Cloudinary has a size cap). Re-encodes to a bitrate that fits,
 * keeping 1080x1920 and the sound. Returns the original path when it already fits.
 */
export async function fitForHost(h: HostSettings, file: string): Promise<{ path: string; shrunk: boolean }> {
  if (h.mediaHost !== 'cloudinary' || statSync(file).size <= CLOUDINARY_MAX) return { path: file, shrunk: false };
  const seconds = await durationOf(file);
  if (!seconds) throw new Error(`${basename(file)} is over 100 MB and its length couldn't be read to shrink it.`);
  // whole file ~85 MB: audio 192 kb/s, the rest for the picture
  const videoKbps = Math.max(1500, Math.floor((85 * 8 * 1024) / seconds - 192));
  const out = join(tmpdir(), `oopsmith-host-${process.pid}-${basename(file)}`);
  const code = await run('ffmpeg', ['-y', '-v', 'error', '-i', file, '-c:v', 'libx264', '-preset', 'medium', '-b:v', `${videoKbps}k`,
    '-maxrate', `${videoKbps}k`, '-bufsize', `${videoKbps * 2}k`, '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', out]);
  if (code !== 0 || !existsSync(out)) throw new Error(`${basename(file)} is over 100 MB and shrinking it with ffmpeg failed.`);
  if (statSync(out).size > CLOUDINARY_MAX) throw new Error(`${basename(file)} is still over 100 MB after shrinking. Use Cloudflare R2 for this one.`);
  return { path: out, shrunk: true };
}

function run(cmd: string, args: string[], onOut?: (s: string) => void): Promise<number> {
  return new Promise((res) => {
    try {
      const p = spawn(cmd, args, { windowsHide: true });
      p.stdout.on('data', (b: Buffer) => onOut?.(b.toString()));
      p.stderr.on('data', () => {});
      p.on('error', () => res(-1));
      p.on('close', (c) => res(c ?? -1));
    } catch { res(-1); }
  });
}
async function durationOf(file: string): Promise<number> {
  let out = '';
  const code = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file], (s) => (out += s));
  const n = Number(out.trim());
  return code === 0 && n > 0 ? n : 0;
}

/** Buffer fetches the file later without signing in: make sure the URL really is public. */
export async function checkPublic(url: string): Promise<boolean> {
  try {
    let r = await fetch(url, { method: 'HEAD', redirect: 'follow' });
    if (r.status === 405) r = await fetch(url, { headers: { range: 'bytes=0-0' } });
    const type = r.headers.get('content-type') ?? '';
    return r.ok && /video|octet-stream/.test(type);
  } catch {
    return false;
  }
}
