import * as path from 'node:path';
import { MIN_PASSWORD } from './passwords.mjs';

/**
 * Runtime configuration from environment variables (see .env.example and
 * docs/DEPLOY-SERVER.md).
 *
 * The predecessor's CLAUDEWATCH_* names are accepted as fallbacks, so a host
 * that ran the old server can switch binaries before renaming its variables.
 */


function pick(env, name, legacy, fallback = '') {
  const value = env[name] ?? (legacy ? env[legacy] : undefined);
  return value === undefined ? fallback : String(value);
}

function bool(text) {
  return /^(true|1|yes)$/i.test(String(text ?? '').trim());
}

function positiveInt(text, fallback, name) {
  if (text === '' || text === undefined) return fallback;
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a positive whole number.`);
  return n;
}

export function loadConfig(env = process.env) {
  const config = {
    port: Number(pick(env, 'PORT', null, '3000')),
    host: pick(env, 'HOST', null, '0.0.0.0'),
    db: pick(env, 'TT_DB', 'CLAUDEWATCH_DB', './data/tokentally.db'),
    adminPassword: pick(env, 'TT_ADMIN_PASSWORD', 'CLAUDEWATCH_ADMIN_PASSWORD'),
    viewerPassword: pick(env, 'TT_VIEWER_PASSWORD', null),
    enrollmentToken: pick(env, 'TT_ENROLLMENT_TOKEN', 'CLAUDEWATCH_ENROLLMENT_TOKEN'),
    requireApproval: bool(pick(env, 'TT_REQUIRE_APPROVAL', 'CLAUDEWATCH_REQUIRE_APPROVAL')),
    // Prefix of the legacy device API the predecessor's VS Code extension calls.
    basePath: pick(env, 'TT_BASE_PATH', 'CLAUDEWATCH_BASE_PATH', '/api').replace(/\/+$/, '') || '/api',
    updatesDir: path.resolve(pick(env, 'TT_UPDATES_DIR', null, './updates')),
    backupDir: pick(env, 'TT_BACKUP_DIR', null, ''),
    backupKeepDays: positiveInt(pick(env, 'TT_BACKUP_KEEP_DAYS', null), 30, 'TT_BACKUP_KEEP_DAYS'),
    trustProxy: bool(pick(env, 'TT_TRUST_PROXY', null)),
  };

  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535) {
    throw new Error(`PORT "${env.PORT}" is not a valid port number.`);
  }
  // Both are optional: the admin password is normally chosen on the
  // dashboard's setup screen. When set, they are hashed into the database the
  // first time the server starts (passwords.mjs) and not used after that.
  if (config.adminPassword && config.adminPassword.length < MIN_PASSWORD) {
    throw new Error(`TT_ADMIN_PASSWORD must be at least ${MIN_PASSWORD} characters, or left out.`);
  }
  if (config.viewerPassword) {
    if (config.viewerPassword.length < MIN_PASSWORD) {
      throw new Error(`TT_VIEWER_PASSWORD must be at least ${MIN_PASSWORD} characters.`);
    }
    if (config.viewerPassword === config.adminPassword) {
      throw new Error('TT_VIEWER_PASSWORD must differ from TT_ADMIN_PASSWORD.');
    }
  }
  if (!config.basePath.startsWith('/') || config.basePath.startsWith('/api/v1')) {
    throw new Error('TT_BASE_PATH must start with "/" and must not be /api/v1 (used by the agent).');
  }
  return config;
}

export const ENV_HELP = `Environment variables (all optional):
  PORT (3000)  HOST (0.0.0.0)  TT_DB (./data/tokentally.db)
  TT_ADMIN_PASSWORD     only to start with a known admin password; normally it is
                        set on the dashboard's setup screen (at least ${MIN_PASSWORD} characters)
  TT_VIEWER_PASSWORD    the same for the read-only login
  TT_ENROLLMENT_TOKEN   shared secret PCs must send to register
  TT_REQUIRE_APPROVAL   "true" to approve each PC by hand
  TT_BASE_PATH (/api)   prefix of the legacy extension API
  TT_UPDATES_DIR (./updates)   TT_BACKUP_DIR   TT_BACKUP_KEEP_DAYS (30)
  TT_TRUST_PROXY        "true" only behind a reverse proxy
`;
