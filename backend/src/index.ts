import express from 'express';
import http from 'http';
import { Server as SocketIOServer } from 'socket.io';
import cors from 'cors';
import { config, validateProductionConfig, isSmtpConfigured } from './config';
import { db } from './database';
import { authRouter } from './modules/auth/auth.controller';
import { usersRouter } from './modules/users/users.controller';
import { roomsRouter } from './modules/rooms/rooms.controller';
import { videoRouter } from './modules/video/video.controller';
import { redactMediaTokenFromUrl } from './modules/video/drive.crypto';
import { driveOAuthRouter } from './modules/video/drive.oauth.controller';
import { livekitRouter } from './modules/livekit/livekit.controller';
import { historyRouter } from './modules/history/history.controller';
import { mediaRouter } from './modules/media/media.controller';
import { registerSocketGateway } from './realtime/socket.gateway';
import { authService } from './modules/auth/auth.service';
import { roomsService } from './modules/rooms/rooms.service';

const app = express();
const server = http.createServer(app);

// Configure Express trust proxy (essential for Railway and reverse proxy environments)
app.set('trust proxy', 1);

export function getCorsOriginOption(): cors.CorsOptions['origin'] {
  if (config.env === 'production') {
    const raw = config.corsOrigin || config.clientUrl;
    const origins = raw.split(',').map((o) => o.trim()).filter(Boolean);
    return (origin, callback) => {
      if (!origin) return callback(null, true);
      if (origins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error(`CORS blocked for origin: ${origin}`));
    };
  }
  return true;
}

// Configure CORS
app.use(
  cors({
    origin: getCorsOriginOption(),
    credentials: true,
  })
);

// Production Security Headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (config.env === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// Health check endpoint
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'SYNCTHEATER Realtime Server',
    environment: config.env,
    smtpConfigured: isSmtpConfigured(),
    timestamp: new Date().toISOString(),
    version: '1.0.0',
  });
});

// Mount modular REST APIs
app.use('/api/auth', authRouter);
app.use('/api/auth/google-drive', driveOAuthRouter);
app.use('/api/users', usersRouter);
app.use('/api/rooms', roomsRouter);
app.use('/api/video', videoRouter);
app.use('/api/media', mediaRouter);
app.use('/api/livekit', livekitRouter);
app.use('/api/history', historyRouter);

// Initialize Socket.IO
const io = new SocketIOServer(server, {
  cors: {
    origin: getCorsOriginOption() as any,
    methods: ['GET', 'POST'],
    credentials: true,
  },
  pingTimeout: 30000,
  pingInterval: 10000,
});

registerSocketGateway(io);

// Global Error Handler
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  const safePath = redactMediaTokenFromUrl(req.originalUrl || req.url || '');
  const safeMessage = redactMediaTokenFromUrl(err?.message || 'Internal server error.');
  console.error('[Global Error]', { method: req.method, path: safePath, message: safeMessage });
  if (res.headersSent) {
    return next(err);
  }
  const statusCode = typeof err?.status === 'number' ? err.status : 500;
  res.status(statusCode).json({ error: statusCode === 500 && config.env === 'production' ? 'Internal server error.' : safeMessage });
});

async function seedInitialData() {
  if (config.env === 'production') {
    console.log('[Seed] Production mode: skipping demo account creation.');
    return;
  }
  try {
    const existing = await db.listRoomsForUser('system-demo-host');
    if (existing.length === 0) {
      console.log('[Seed] Seeding demo host and initial cinema rooms...');
      // Create demo host user
      let hostUser;
      try {
        const reg = await authService.register({
          email: 'demo@synctheater.com',
          username: 'CinemaHost',
          password: 'Password123!',
        });
        hostUser = reg.user;
      } catch (e) {
        hostUser = await db.findUserByUsername('CinemaHost');
      }

      if (hostUser) {
        // Room 1: Synthwave & Sci-Fi Cinema (Private)
        await roomsService.createRoom({
          name: 'Classic Sci-Fi & Synthwave Night',
          description: 'Relaxed evening watching iconic sci-fi aesthetics and synchronized ambient cinema.',
          privacy: 'PRIVATE',
          maxCapacity: 50,
          initialVideoUrl: 'https://www.youtube.com/watch?v=4xDzrJKXOOY',
          ownerId: hostUser.id,
        });

        // Room 2: Community Cinema (Private)
        await roomsService.createRoom({
          name: 'Community Cinema Lounge',
          description: 'A private watch party lounge for short films, trailers, and video essays together.',
          privacy: 'PRIVATE',
          maxCapacity: 25,
          initialVideoUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          ownerId: hostUser.id,
        });
        console.log('[Seed] Initial private cinema rooms created successfully.');
      }
    }
  } catch (err) {
    console.warn('[Seed] Seed warning:', err);
  }
}

export interface GracefulShutdownDeps {
  httpServer: Pick<http.Server, 'listening' | 'close'>;
  socketServer: Pick<SocketIOServer, 'close'>;
  closeDatabase: () => Promise<void>;
  timeoutMs?: number;
  onExit?: (code: number) => void;
}

export function createGracefulShutdown(deps: GracefulShutdownDeps) {
  let shutdownPromise: Promise<void> | null = null;
  const timeoutMs = deps.timeoutMs ?? config.shutdown.timeoutMs;
  const onExit = deps.onExit ?? ((code: number) => process.exit(code));

  return function shutdown(signal: string): Promise<void> {
    if (shutdownPromise) {
      console.log(`[Shutdown] Ignoring duplicate ${signal}; shutdown already in progress.`);
      return shutdownPromise;
    }

    console.log(`[Shutdown] Received ${signal}. Starting graceful shutdown...`);

    shutdownPromise = (async () => {
      let forceTimer: NodeJS.Timeout | undefined;
      let timedOut = false;

      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        forceTimer = setTimeout(() => {
          timedOut = true;
          reject(new Error(`Graceful shutdown timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        forceTimer.unref?.();
      });

      const gracefulWork = (async () => {
        // 1. Stop Socket.IO and reject new WebSocket connections
        await new Promise<void>((resolve, reject) => {
          try {
            deps.socketServer.close((err?: Error) => {
              // Socket.IO may pass ERR_SERVER_NOT_RUNNING if HTTP server was not listening
              if (err && (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') {
                return reject(err);
              }
              resolve();
            });
          } catch (err) {
            reject(err);
          }
        });

        // 2. Stop accepting new HTTP requests and drain active connections
        if (deps.httpServer.listening) {
          await new Promise<void>((resolve, reject) => {
            deps.httpServer.close((err?: Error) => {
              if (err && (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') {
                return reject(err);
              }
              resolve();
            });
          });
        }

        // 3. Close PostgreSQL connection pool
        await deps.closeDatabase();
      })();

      try {
        await Promise.race([gracefulWork, timeoutPromise]);
        if (forceTimer) clearTimeout(forceTimer);
        console.log('[Shutdown] Graceful shutdown complete.');
        onExit(0);
      } catch (err: any) {
        if (forceTimer) clearTimeout(forceTimer);
        console.error('[Shutdown] Error during shutdown:', {
          timedOut,
          message: err?.message || String(err),
        });
        onExit(1);
      }
    })();

    return shutdownPromise;
  };
}

async function startServer() {
  try {
    validateProductionConfig();
    await db.initialize();
    await seedInitialData();

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(config.port, '0.0.0.0', () => {
        console.log(`====================================================`);
        console.log(`🍿 SYNCTHEATER Server running on port ${config.port}`);
        console.log(`🚀 REST API Base: http://localhost:${config.port}/api`);
        console.log(`⚡ WebSocket Gateway: ws://localhost:${config.port}`);
        console.log(`====================================================`);
      });
    });
  } catch (err) {
    console.error('Failed to start server:', err);
    await db.close().catch((closeErr) => {
      console.error('[Startup] Failed to close database pool during startup cleanup:', {
        message: closeErr?.message || String(closeErr),
      });
    });
    process.exit(1);
  }
}

const shutdown = createGracefulShutdown({
  httpServer: server,
  socketServer: io,
  closeDatabase: () => db.close(),
});

// Start if executed directly
if (require.main === module) {
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  void startServer();
}

export { app, server, io, startServer, shutdown };
