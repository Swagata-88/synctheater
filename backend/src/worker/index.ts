import { config } from '../config';
import { db } from '../database';
import { MediaCompatibilityResolver } from '../modules/media/compatibility.resolver';
import { createHlsRenditionProcessor } from '../modules/media/hls.rendition.processor';
import { MediaJobQueueRepository } from '../modules/media/job.queue.repository';
import { MediaProbeService } from '../modules/media/media.probe.service';
import { createProbeJobProcessor } from '../modules/media/media.probe.worker';
import { LocalVolumeRenditionStorage } from '../modules/media/rendition.storage';
import { googleDriveApiMediaProvider } from '../modules/video/drive.api.provider';
import { MediaWorker } from './media.worker';

async function main(): Promise<void> {
  await db.initialize();

  if (!db.isPostgres() || !db.getPool()) {
    throw new Error('WORKER_POSTGRES_REQUIRED: Media worker cannot run on in-memory fallback storage');
  }

  const queue = new MediaJobQueueRepository(
    () => db.getPool(),
    () => db.isPostgres(),
  );
  const storage = new LocalVolumeRenditionStorage();
  const probeService = new MediaProbeService();
  const resolver = new MediaCompatibilityResolver();
  const resolveHostUserId = async (roomId: string | null) => {
    if (!roomId) return null;
    const room = await db.findRoomById(roomId);
    return room?.ownerId ?? null;
  };

  const probeProcessor = createProbeJobProcessor({
    probeService,
    driveProvider: googleDriveApiMediaProvider,
    resolveHostUserId,
  });

  const hlsProcessor = createHlsRenditionProcessor({
    storage,
    driveProvider: googleDriveApiMediaProvider,
    probeService,
    resolver,
    resolveHostUserId,
  });

  const ttlSweepTimer = setInterval(() => {
    storage.cleanupExpiredRenditions();
  }, 15 * 60 * 1000);
  ttlSweepTimer.unref?.();

  const healthPort = process.env.MEDIA_WORKER_HEALTH_PORT
    ? Number(process.env.MEDIA_WORKER_HEALTH_PORT)
    : undefined;

  const worker = new MediaWorker({
    workerId: process.env.MEDIA_WORKER_ID,
    pollIntervalMs: process.env.MEDIA_WORKER_POLL_MS
      ? Number(process.env.MEDIA_WORKER_POLL_MS)
      : undefined,
    heartbeatIntervalMs: process.env.MEDIA_WORKER_HEARTBEAT_MS
      ? Number(process.env.MEDIA_WORKER_HEARTBEAT_MS)
      : undefined,
    leaseDurationMs: process.env.MEDIA_WORKER_LEASE_MS
      ? Number(process.env.MEDIA_WORKER_LEASE_MS)
      : undefined,
    shutdownGraceMs: config.shutdown.timeoutMs,
    healthPort: Number.isFinite(healthPort) ? healthPort : undefined,
    healthHost: process.env.MEDIA_WORKER_HEALTH_HOST,
    requirePostgres: true,
    requireMediaBinaries: true,
    failFastOnInvalidEnvironment: process.env.MEDIA_WORKER_ALLOW_MISSING_BINARIES !== 'true',
    isDatabaseReady: () => db.isPostgres() && db.getPool() !== null,
    queue,
    processor: async (job, context) => {
      if (job.profile === 'probe_v1') {
        return probeProcessor(job, context);
      }
      return hlsProcessor(job, context);
    },
  });

  const handleSignal = async (signal: string) => {
    clearInterval(ttlSweepTimer);
    await worker.stop(signal);
    await db.close();
    process.exit(0);
  };

  process.once('SIGTERM', () => {
    void handleSignal('SIGTERM');
  });
  process.once('SIGINT', () => {
    void handleSignal('SIGINT');
  });

  await worker.start();
}

if (require.main === module) {
  main().catch((err) => {
    console.error(
      JSON.stringify({
        ts: new Date().toISOString(),
        level: 'error',
        component: 'media-worker',
        event: 'worker.fatal_startup_error',
        error: String(err?.message ?? err),
      }),
    );
    process.exit(1);
  });
}
