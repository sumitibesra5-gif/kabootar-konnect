import crypto from 'crypto';
import dotenv from 'dotenv';

dotenv.config();

const runtimeJwtSecret = process.env.JWT_SECRET && process.env.JWT_SECRET.trim().length >= 16
  ? process.env.JWT_SECRET.trim()
  : crypto.randomBytes(32).toString('hex');

const runtimeEncSecret = process.env.ENCRYPTION_KEY && process.env.ENCRYPTION_KEY.trim().length >= 16
  ? process.env.ENCRYPTION_KEY.trim()
  : runtimeJwtSecret;

export const config = {
  port: Number(process.env.PORT || 4000),
  udpRelayPort: Number(process.env.UDP_RELAY_PORT || 51820),
  publicHost: process.env.PUBLIC_HOST || 'localhost',
  databaseUrl: process.env.DATABASE_URL || 'postgres://kabootar:kabootar_secret@localhost:5432/kabootar_konect',
  jwtSecret: runtimeJwtSecret,
  encryptionKey: crypto.createHash('sha256').update(runtimeEncSecret).digest(),
  openRouterApiKey: process.env.OPENROUTER_API_KEY?.trim() || '',
  allowedOrigins: (process.env.ALLOWED_ORIGINS || 'http://localhost:4000')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
};
