import { loadConfig } from './config.js';
import { runMigrations } from './migrate.js';

await runMigrations(loadConfig().DATABASE_URL);
console.log('migrations applied');
