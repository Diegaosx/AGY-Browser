import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CONFIG_DIR = path.join(os.homedir(), '.agy-browser');
const TOKEN_FILE = path.join(CONFIG_DIR, 'pairing.json');

export function getOrCreatePairingToken(): string {
  const fromEnv = process.env.AGY_BROWSER_TOKEN?.trim();
  if (fromEnv) return fromEnv;

  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  if (fs.existsSync(TOKEN_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8')) as { token?: string };
      if (parsed.token && parsed.token.trim()) {
        return parsed.token.trim();
      }
    } catch {
      // Recria arquivo corrompido.
    }
  }

  const token = `agy_pair_${crypto.randomBytes(18).toString('hex')}`;
  fs.writeFileSync(TOKEN_FILE, JSON.stringify({ token, createdAt: new Date().toISOString() }, null, 2), {
    mode: 0o600
  });
  return token;
}
