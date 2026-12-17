import cors from 'cors';
import express, { NextFunction, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import http from 'http';
import path from 'path';
import { WebSocketServer } from 'ws';
import { config } from './config';
import { runMigrations } from './db/migrate';
import { logSystem, pool } from './db/pool';
import { adminRouter } from './routes/v1/admin';
import { authRouter } from './routes/v1/auth';
import { chatRouter } from './routes/v1/chat';
import { friendsRouter } from './routes/v1/friends';
import { minecraftRouter } from './routes/v1/minecraft';
import { notificationsRouter } from './routes/v1/notifications';
import { roomsRouter } from './routes/v1/rooms';
import { usersRouter } from './routes/v1/users';
import { vpnRouter } from './routes/v1/vpn';
import { udpRelay } from './services/udpRelay';
import { attachWebSocketHub } from './services/wsHub';

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);

  app.use(
    helmet({
      contentSecurityPolicy: false,
    }),
  );

  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin) return callback(null, true); // Native Android / Windows clients
        if (config.allowedOrigins.includes(origin)) return callback(null, true);
        return callback(new Error('Origin not allowed by CORS'));
      },
      credentials: true,
    }),
  );

  app.use(express.json({ limit: '1mb' }));

  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
  });

  const apiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 180,
    standardHeaders: true,
    legacyHeaders: false,
  });

  app.get('/api/v1/health', async (_req, res) => {
    try {
      await pool.query('SELECT 1');
      res.json({
        status: 'ok',
        service: 'Kabootar Konect Backend',
        version: '1.0.0',
        udpRelay: udpRelay.getStats(),
      });
    } catch {
      res.status(503).json({ status: 'degraded', error: 'DATABASE_UNREACHABLE' });
    }
  });

  app.use('/api/v1/auth', authLimiter, authRouter);
  app.use('/api/v1/rooms', apiLimiter, roomsRouter);
  app.use('/api/v1/friends', apiLimiter, friendsRouter);
  app.use('/api/v1/chat', apiLimiter, chatRouter);
  app.use('/api/v1/vpn', apiLimiter, vpnRouter);
  app.use('/api/v1/minecraft', apiLimiter, minecraftRouter);
  app.use('/api/v1/notifications', apiLimiter, notificationsRouter);
  app.use('/api/v1/users', apiLimiter, usersRouter);
  app.use('/api/v1/admin', apiLimiter, adminRouter);

  const adminPublicDir = path.join(__dirname, 'public', 'admin');
  app.use('/admin', express.static(adminPublicDir));
  app.get('/', (_req, res) => {
    res.redirect('/admin');
  });

  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    void logSystem('error', 'http', err.message, { stack: err.stack?.slice(0, 400) });
    res.status(500).json({ error: 'INTERNAL_ERROR', message: 'An unexpected server error occurred.' });
  });

  return app;
}

async function startServer() {
  await runMigrations();
  await udpRelay.start();

  const app = createApp();
  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });
  attachWebSocketHub(wss);

  server.listen(config.port, () => {
    console.log(`Kabootar Konect Backend listening on http://0.0.0.0:${config.port}`);
    console.log(`Admin Dashboard available at http://localhost:${config.port}/admin`);
  });
}

if (require.main === module) {
  startServer().catch((err) => {
    console.error('Failed to start Kabootar Konect Backend:', err);
    process.exit(1);
  });
}
