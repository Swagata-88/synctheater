import { DriveMediaProvider } from '../video/drive.provider';
import { MediaWorkerJobProcessor } from '../../worker/media.worker';
import { MediaProbeService } from './media.probe.service';

export interface ProbeJobProcessorDeps {
  probeService: MediaProbeService;
  driveProvider: DriveMediaProvider;
  resolveHostUserId: (roomId: string | null) => Promise<string | null>;
}

export function createProbeJobProcessor(
  deps: ProbeJobProcessorDeps,
): MediaWorkerJobProcessor {
  return async (job, context) => {
    if (context.signal.aborted) {
      throw new Error('PROBE_ABORTED');
    }

    const hostUserId = await deps.resolveHostUserId(job.roomId);
    if (!hostUserId) {
      throw new Error('PROBE_HOST_UNAVAILABLE');
    }

    const alive = await context.heartbeat();
    if (!alive || context.signal.aborted) {
      throw new Error('PROBE_CANCELLED_OR_LEASE_LOST');
    }

    const result = await deps.probeService.probeGoogleDriveFile({
      driveProvider: deps.driveProvider,
      hostUserId,
      fileId: job.sourceFileId,
      signal: context.signal,
    });

    return {
      probeMetadata: result.metadata as unknown as Record<string, unknown>,
      metrics: {
        bytesTransferred: result.bytesTransferred,
        probeStrategy: result.metadata.probeStrategy,
      },
    };
  };
}
