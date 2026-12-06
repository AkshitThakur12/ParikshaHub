import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from 'pg';
import { config } from './config';

let writePool: Pool | null = null;
let readPool: Pool | null = null;

export function getPool(): Pool {
  if (!writePool) {
    writePool = new Pool({
      connectionString: config.databaseUrl,
      max: Number(process.env.PG_POOL_MAX || 25),
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
    });
  }
  return writePool;
}

export function getReadPool(): Pool {
  if (!readPool) {
    readPool = new Pool({
      connectionString: config.readDatabaseUrl,
      max: Number(process.env.PG_READ_POOL_MAX || 50),
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
    });
  }
  return readPool;
}

export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params?: unknown[]
): Promise<QueryResult<T>> {
  return getPool().query<T>(text, params);
}

export async function readQuery<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params?: unknown[]
): Promise<QueryResult<T>> {
  return getReadPool().query<T>(text, params);
}

export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>,
  isolation?: 'READ COMMITTED' | 'REPEATABLE READ' | 'SERIALIZABLE'
): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query(
      isolation ? `BEGIN ISOLATION LEVEL ${isolation}` : 'BEGIN'
    );
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function closePools(): Promise<void> {
  if (writePool) {
    await writePool.end();
    writePool = null;
  }
  if (readPool) {
    await readPool.end();
    readPool = null;
  }
}

