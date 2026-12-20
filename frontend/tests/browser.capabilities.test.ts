import { describe, expect, it, vi } from 'vitest';
import { detectBrowserCapabilities } from '../src/lib/browserCapabilities';

describe('Phase 20.2B — Browser Capability Detection', () => {
  it('uses canPlayType and MediaSource.isTypeSupported while keeping unknown capabilities UNKNOWN', () => {
    const createElementSpy = vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      if (tag === 'video') {
        return {
          canPlayType: (mime: string) => {
            if (mime.includes('avc1.42E01E') || mime.includes('avc1.64001F') || mime.includes('mp4a.40.2')) {
              return 'probably';
            }
            if (mime.includes('hvc1')) {
              return 'maybe';
            }
            return '';
          },
        } as any;
      }
      return {} as any;
    });

    const report = detectBrowserCapabilities();
    expect(report.detectionSource).toBe('BROWSER_FEATURE_DETECTION');
    expect(report.containers.mp4).toBe('SUPPORTED');
    expect(report.containers.matroska).toBe('UNSUPPORTED');
    expect(report.videoCodecs.h264).toBe('SUPPORTED');
    expect(report.videoCodecs.h264High10).toBe('UNKNOWN');
    // 'maybe' must remain UNKNOWN rather than SUPPORTED
    expect(report.videoCodecs.hevc).toBe('UNKNOWN');
    expect(report.multichannelAudio).toBe('UNKNOWN');

    createElementSpy.mockRestore();
  });
});
