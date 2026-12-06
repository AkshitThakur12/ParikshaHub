import Redis from 'ioredis';
import { config } from './config';

let sharedRedis: Redis | null = null;

export function getRedis(): Redis {
  if (!sharedRedis) {
    sharedRedis = new Redis(config.redisUrl, {
      maxRetriesPerRequest: null,
      enableReadyCheck: false,
    });
  }
  return sharedRedis;
}

export function createBullConnection(): { url: string; maxRetriesPerRequest: null } {
  return {
    url: config.redisUrl,
    maxRetriesPerRequest: null,
  };
}

export async function closeRedis(): Promise<void> {
  if (sharedRedis) {
    await sharedRedis.quit();
    sharedRedis = null;
  }
}

