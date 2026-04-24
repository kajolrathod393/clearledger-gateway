import type { Knex } from 'knex';
import * as dotenv from 'dotenv';
dotenv.config();

const base: Knex.Config = {
  client: 'pg',
  migrations: {
    directory: './migrations',
    extension: 'ts',
    tableName: 'knex_migrations',
  },
};

const config: Record<string, Knex.Config> = {
  development: {
    ...base,
    connection: process.env.DATABASE_URL ?? {
      host: process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_PORT ?? 5432),
      user: process.env.DB_USER ?? 'postgres',
      password: process.env.DB_PASSWORD ?? 'postgres',
      database: process.env.DB_NAME ?? 'payments',
    },
  },
  test: {
    ...base,
    connection: {
      host: process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_PORT ?? 5432),
      user: process.env.DB_USER ?? 'postgres',
      password: process.env.DB_PASSWORD ?? 'postgres',
      database: (process.env.DB_NAME ?? 'payments') + '_test',
    },
  },
  production: {
    ...base,
    connection: {
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false },
    },
    pool: { min: 2, max: 20 },
  },
};

export default config;
module.exports = config;
