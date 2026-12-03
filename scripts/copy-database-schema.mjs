import { copyFileSync } from 'node:fs';

copyFileSync(
  new URL('../src/infrastructure/database/schema.sql', import.meta.url),
  new URL('../dist/infrastructure/database/schema.sql', import.meta.url),
);
