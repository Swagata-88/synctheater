import express from 'express';
import request from 'supertest';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createDriveOAuthRouter } from '../src/modules/video/drive.oauth.controller';
import { GoogleDriveOAuthService } from '../src/modules/video/drive.oauth.service';
import { videoRouter } from '../src/modules/video/video.controller';
import { googleDriveApiMediaProvider } from '../src/modules/video/drive.api.provider';
import { authService } from '../src/modules/auth/auth.service';
import { db } from '../src/database';

describe('Phase 17.5.2: Google Picker Token & File Validation Endpoints', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(db, 'findUserById').mockResolvedValue({
      id: 'user-1',
      email: 'u@example.com',
      username: 'u1',
      passwordHash: 'hash',
      role: 'USER',
      emailVerified: true,
      ageBand: 'AGE_18_PLUS',
      consentStatus: 'NOT_REQUIRED',
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  });

  it('GET /api/auth/google-drive/picker-token requires authentication and returns short-lived accessToken', async () => {
    const mockOAuth = {
      getValidAccessToken: vi.fn().mockResolvedValue('ya29.short-lived-access'),
    } as unknown as GoogleDriveOAuthService;

    const app = express();
    app.use('/api/auth/google-drive', createDriveOAuthRouter(mockOAuth));

    const unauthRes = await request(app).get('/api/auth/google-drive/picker-token');
    expect(unauthRes.status).toBe(401);

    vi.spyOn(authService, 'verifyToken').mockResolvedValue({
      userId: 'user-1',
      email: 'u@example.com',
      username: 'u1',
      role: 'USER',
    });

    const okRes = await request(app)
      .get('/api/auth/google-drive/picker-token')
      .set('Authorization', 'Bearer valid-jwt');
    expect(okRes.status).toBe(200);
    expect(okRes.headers['cache-control']).toBe('no-store');
    expect(okRes.headers['pragma']).toBe('no-cache');
    expect(okRes.body).toEqual({ accessToken: 'ya29.short-lived-access' });
  });

  it('POST /api/video/drive/validate rejects invalid fileId and non-video MIME types and accepts valid video metadata', async () => {
    vi.spyOn(authService, 'verifyToken').mockResolvedValue({
      userId: 'user-1',
      email: 'u@example.com',
      username: 'u1',
      role: 'USER',
    });

    const app = express();
    app.use(express.json());
    app.use('/api/video', videoRouter);

    const badIdRes = await request(app)
      .post('/api/video/drive/validate')
      .set('Authorization', 'Bearer valid-jwt')
      .send({ fileId: '../bad' });
    expect(badIdRes.status).toBe(400);

    vi.spyOn(googleDriveApiMediaProvider, 'getMetadata').mockResolvedValueOnce({
      fileId: 'driveDoc123456',
      name: 'notes.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 500,
      canDownload: true,
    });
    const pdfRes = await request(app)
      .post('/api/video/drive/validate')
      .set('Authorization', 'Bearer valid-jwt')
      .send({ fileId: 'driveDoc123456' });
    expect(pdfRes.status).toBe(415);

    vi.spyOn(googleDriveApiMediaProvider, 'getMetadata').mockResolvedValueOnce({
      fileId: 'driveVid123456',
      name: 'movie.mp4',
      mimeType: 'video/mp4',
      sizeBytes: 2048,
      canDownload: true,
    });
    const okRes = await request(app)
      .post('/api/video/drive/validate')
      .set('Authorization', 'Bearer valid-jwt')
      .send({ fileId: 'driveVid123456' });
    expect(okRes.status).toBe(200);
    expect(okRes.body).toEqual({
      valid: true,
      fileId: 'driveVid123456',
      name: 'movie.mp4',
      mimeType: 'video/mp4',
      sizeBytes: 2048,
      shareUrl: 'https://drive.google.com/file/d/driveVid123456/view',
    });
  });
});
