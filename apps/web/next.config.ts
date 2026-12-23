import type { NextConfig } from 'next';
import path from 'node:path';

try {
  process.loadEnvFile(path.resolve(process.cwd(), '../../.env'));
} catch {
  // pas de .env : valeurs par défaut
}

const nextConfig: NextConfig = {
  transpilePackages: ['@copyledger/core'],
  serverExternalPackages: ['better-sqlite3'],
  turbopack: {
    rules: {
      '*.css': { loaders: ['@tailwindcss/turbopack'], as: '*.css' },
    },
  },
};

export default nextConfig;
