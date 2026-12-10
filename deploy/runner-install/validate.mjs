// Validate a single installation role using the runtime's own parser.
import { loadConfig } from '/app/packages/shared/dist/config.js';
import { loadMigrationConfig } from './migration-config.mjs';

try {
  const role = process.argv[2];
  if (role === 'migrate') loadMigrationConfig();
  else loadConfig(role);
} catch {
  console.error('The installed runner role configuration is invalid.');
  process.exitCode = 1;
}
