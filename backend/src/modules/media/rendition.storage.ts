import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

export interface StoredRenditionMetadata {
  renditionId: string;
  roomId: string;
  sourceFileId: string;
  sourceFingerprint: string;
  tier: string;
  profile: string;
  createdAt: string;
  expiresAt: string;
}

export interface RenditionStorage {
  getRootDir(): string;
  createRenditionId(): string;
  ensureRenditionDir(roomId: string, renditionId: string): string;
  resolveAssetPath(roomId: string, renditionId: string, relativeAssetPath: string): string;
  writeMetadata(meta: StoredRenditionMetadata): void;
  readMetadata(roomId: string, renditionId: string): StoredRenditionMetadata | null;
  assetExists(roomId: string, renditionId: string, relativeAssetPath: string): boolean;
  getAssetSize(roomId: string, renditionId: string, relativeAssetPath: string): number | null;
  openAssetReadStream(
    roomId: string,
    renditionId: string,
    relativeAssetPath: string,
    range?: { start: number; end: number },
  ): fs.ReadStream;
  deleteRendition(roomId: string, renditionId: string): boolean;
  deleteRoomRenditions(roomId: string): number;
  cleanupExpiredRenditions(now?: Date): { deletedCount: number; deletedIds: string[] };
}

const SAFE_SEGMENT_RE = /^[a-zA-Z0-9_-]{3,80}$/;

function sanitizeScopeId(id: string, label: string): string {
  const trimmed = id.trim();
  if (!SAFE_SEGMENT_RE.test(trimmed)) {
    throw new Error(`Invalid ${label} for rendition storage`);
  }
  return trimmed;
}

export class LocalVolumeRenditionStorage implements RenditionStorage {
  private readonly rootDir: string;

  constructor(rootDir?: string) {
    const envDir = process.env.MEDIA_RENDITION_STORAGE_DIR?.trim();
    if (!rootDir && !envDir && process.env.NODE_ENV === 'production') {
      throw new Error(
        'MEDIA_RENDITION_STORAGE_DIR is required in production; refusing to fall back to ephemeral temp storage.',
      );
    }
    this.rootDir = path.resolve(
      rootDir ?? envDir ?? path.join(os.tmpdir(), 'synctheater-renditions'),
    );
  }

  public getRootDir(): string {
    return this.rootDir;
  }

  public createRenditionId(): string {
    return `rnd_${crypto.randomBytes(16).toString('hex')}`;
  }

  public getRenditionDir(roomId: string, renditionId: string): string {
    const safeRoom = sanitizeScopeId(roomId, 'roomId');
    const safeRendition = sanitizeScopeId(renditionId, 'renditionId');
    const resolved = path.resolve(this.rootDir, safeRoom, safeRendition);
    const rel = path.relative(this.rootDir, resolved);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error('Rendition directory escapes storage root');
    }
    return resolved;
  }

  public ensureRenditionDir(roomId: string, renditionId: string): string {
    const dir = this.getRenditionDir(roomId, renditionId);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  public resolveAssetPath(
    roomId: string,
    renditionId: string,
    relativeAssetPath: string,
  ): string {
    if (!relativeAssetPath || relativeAssetPath.includes('\0')) {
      throw new Error('Invalid rendition asset path');
    }
    const cleanRel = relativeAssetPath.replace(/^\/+/, '');
    if (!cleanRel || cleanRel.includes('..') || path.isAbsolute(cleanRel)) {
      throw new Error(`Unsafe rendition asset path: ${relativeAssetPath}`);
    }

    const baseDir = this.getRenditionDir(roomId, renditionId);
    const resolved = path.resolve(baseDir, cleanRel);
    const rel = path.relative(baseDir, resolved);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Asset path escapes rendition directory: ${relativeAssetPath}`);
    }

    if (fs.existsSync(baseDir) && fs.existsSync(resolved)) {
      const realBase = fs.realpathSync(baseDir);
      const realTarget = fs.realpathSync(resolved);
      const realRel = path.relative(realBase, realTarget);
      if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
        throw new Error(`Symlink escape detected for asset path: ${relativeAssetPath}`);
      }
    }

    return resolved;
  }

  public writeMetadata(meta: StoredRenditionMetadata): void {
    const dir = this.ensureRenditionDir(meta.roomId, meta.renditionId);
    const metaPath = path.join(dir, 'rendition.meta.json');
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8');
  }

  public readMetadata(roomId: string, renditionId: string): StoredRenditionMetadata | null {
    try {
      const dir = this.getRenditionDir(roomId, renditionId);
      const metaPath = path.join(dir, 'rendition.meta.json');
      if (!fs.existsSync(metaPath)) return null;
      const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      return parsed as StoredRenditionMetadata;
    } catch {
      return null;
    }
  }

  public assetExists(roomId: string, renditionId: string, relativeAssetPath: string): boolean {
    try {
      const p = this.resolveAssetPath(roomId, renditionId, relativeAssetPath);
      return fs.existsSync(p) && fs.statSync(p).isFile();
    } catch {
      return false;
    }
  }

  public getAssetSize(
    roomId: string,
    renditionId: string,
    relativeAssetPath: string,
  ): number | null {
    try {
      const p = this.resolveAssetPath(roomId, renditionId, relativeAssetPath);
      if (!fs.existsSync(p)) return null;
      const st = fs.statSync(p);
      return st.isFile() ? st.size : null;
    } catch {
      return null;
    }
  }

  public openAssetReadStream(
    roomId: string,
    renditionId: string,
    relativeAssetPath: string,
    range?: { start: number; end: number },
  ): fs.ReadStream {
    const p = this.resolveAssetPath(roomId, renditionId, relativeAssetPath);
    return fs.createReadStream(
      p,
      range ? { start: range.start, end: range.end } : undefined,
    );
  }

  public deleteRendition(roomId: string, renditionId: string): boolean {
    try {
      const dir = this.getRenditionDir(roomId, renditionId);
      if (!fs.existsSync(dir)) return false;
      fs.rmSync(dir, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  }

  public deleteRoomRenditions(roomId: string): number {
    const safeRoom = sanitizeScopeId(roomId, 'roomId');
    const roomDir = path.resolve(this.rootDir, safeRoom);
    const rel = path.relative(this.rootDir, roomDir);
    if (rel.startsWith('..') || path.isAbsolute(rel) || !fs.existsSync(roomDir)) {
      return 0;
    }
    const entries = fs.readdirSync(roomDir, { withFileTypes: true });
    let count = 0;
    for (const entry of entries) {
      if (entry.isDirectory()) count += 1;
    }
    fs.rmSync(roomDir, { recursive: true, force: true });
    return count;
  }

  public cleanupExpiredRenditions(
    now: Date = new Date(),
  ): { deletedCount: number; deletedIds: string[] } {
    if (!fs.existsSync(this.rootDir)) {
      return { deletedCount: 0, deletedIds: [] };
    }

    let deletedCount = 0;
    const deletedIds: string[] = [];
    const nowMs = now.getTime();

    for (const roomEntry of fs.readdirSync(this.rootDir, { withFileTypes: true })) {
      if (!roomEntry.isDirectory()) continue;
      const roomDir = path.join(this.rootDir, roomEntry.name);
      for (const rndEntry of fs.readdirSync(roomDir, { withFileTypes: true })) {
        if (!rndEntry.isDirectory()) continue;
        const rndDir = path.join(roomDir, rndEntry.name);
        const metaPath = path.join(rndDir, 'rendition.meta.json');
        if (!fs.existsSync(metaPath)) continue;
        try {
          const meta = JSON.parse(
            fs.readFileSync(metaPath, 'utf8'),
          ) as StoredRenditionMetadata;
          const expMs = new Date(meta.expiresAt).getTime();
          if (Number.isFinite(expMs) && expMs <= nowMs) {
            fs.rmSync(rndDir, { recursive: true, force: true });
            deletedCount += 1;
            deletedIds.push(rndEntry.name);
          }
        } catch {
          // Ignore malformed metadata during TTL sweep
        }
      }
    }

    return { deletedCount, deletedIds };
  }
}
