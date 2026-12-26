import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { requireEnv } from './require-env.js';

const pool = new Pool({ connectionString: requireEnv(process.env, 'DATABASE_URL') });
try {
  await migrate(drizzle(pool), { migrationsFolder: 'migrations' });
  console.log('Migrations applied');
} finally {
  await pool.end();
}
