import knex, { Knex } from 'knex';
import * as dotenv from 'dotenv';
import { logger } from '../utils/logger';
dotenv.config();

const env = process.env.NODE_ENV ?? 'development';

const connection: Knex.PgConnectionConfig | string =
  process.env.DATABASE_URL
    ? process.env.DATABASE_URL
    : {
        host: process.env.DB_HOST ?? 'localhost',
        port: Number(process.env.DB_PORT ?? 5432),
        user: process.env.DB_USER ?? 'postgres',
        password: process.env.DB_PASSWORD ?? 'postgres',
        database:
          (process.env.DB_NAME ?? 'payments') + (env === 'test' ? '_test' : ''),
      };

const db = knex({
  client: 'pg',
  connection,
  pool: { min: 2, max: 10 },
  migrations: {
    directory: '../../migrations',
    extension: 'ts',
    tableName: 'knex_migrations',
  },
});

export async function connectDB(): Promise<void> {
  await db.raw('SELECT 1');
  logger.info('db', 'db.connected', {
    env,
    database: typeof connection === 'string' ? 'DATABASE_URL' : connection.database,
  });
}

export default db;
