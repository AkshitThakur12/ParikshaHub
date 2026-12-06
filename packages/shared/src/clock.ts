import { query } from './db';
import { getRedis } from './redis';

const CLOCK_OFFSET_KEY = 'system:clock:offset_ms';

export class ClockService {
  static async getOffsetMs(): Promise<number> {
    try {
      const redis = getRedis();
      const raw = await redis.get(CLOCK_OFFSET_KEY);
      if (raw !== null) {
        const parsed = Number(raw);
        if (!Number.isNaN(parsed)) return parsed;
      }
    } catch {
      // Fallback to DB if Redis is temporarily unavailable
    }
    try {
      const res = await query<{ value: { offsetMs?: number } }>(
        `SELECT value FROM system_settings WHERE key = 'clock_offset_ms'`
      );
      if (res.rows[0]?.value?.offsetMs !== undefined) {
        return Number(res.rows[0].value.offsetMs);
      }
    } catch {
      // Ignore during bootstrap
    }
    return 0;
  }

  static async now(): Promise<Date> {
    const offset = await ClockService.getOffsetMs();
    return new Date(Date.now() + offset);
  }

  static async setOffsetMs(offsetMs: number): Promise<Date> {
    const rounded = Math.trunc(offsetMs);
    await query(
      `INSERT INTO system_settings (key, value, updated_at)
       VALUES ('clock_offset_ms', $1::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET value = $1::jsonb, updated_at = NOW()`,
      [JSON.stringify({ offsetMs: rounded })]
    );
    try {
      await getRedis().set(CLOCK_OFFSET_KEY, String(rounded));
    } catch {
      // ignore
    }
    return new Date(Date.now() + rounded);
  }

  static async setVirtualTime(targetIsoOrDate: string | Date): Promise<Date> {
    const targetMs =
      typeof targetIsoOrDate === 'string'
        ? Date.parse(targetIsoOrDate)
        : targetIsoOrDate.getTime();
    if (Number.isNaN(targetMs)) {
      throw new Error(`Invalid target time: ${String(targetIsoOrDate)}`);
    }
    return ClockService.setOffsetMs(targetMs - Date.now());
  }

  static async advanceBy(deltaMs: number): Promise<Date> {
    const currentOffset = await ClockService.getOffsetMs();
    return ClockService.setOffsetMs(currentOffset + deltaMs);
  }

  static async reset(): Promise<Date> {
    return ClockService.setOffsetMs(0);
  }
}

