import crypto from 'node:crypto';
import pg from 'pg';

export type Consent = {
  status: boolean;
  username: boolean;
  coordinates: boolean;
  server: boolean;
  delegatedMessages: boolean;
  delegates: string[];
};

export type ActivationGrant = {
  installationId: string;
  username: string;
  ownerDiscordId: string;
  consent: Consent;
  expiresAt: number;
};

export type OnlineUser = { installationId: string; username: string; consent: Consent };

type ActivationRow = {
  installation_id: string;
  minecraft_username: string;
  owner_discord_id: string;
  consent: Consent;
  expires_at: Date;
};

/** Keeps database credentials exclusively in DATABASE_URL. */
export class Database {
  private readonly pool: pg.Pool;

  constructor(connectionString: string) {
    this.pool = new pg.Pool({ connectionString, ssl: { rejectUnauthorized: true }, max: 10 });
  }

  async initialize(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS activations (
        installation_id UUID PRIMARY KEY,
        minecraft_username TEXT NOT NULL,
        username_normalized TEXT NOT NULL UNIQUE,
        owner_discord_id TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        consent JSONB NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS friend_delegates (
        installation_id UUID NOT NULL REFERENCES activations(installation_id) ON DELETE CASCADE,
        discord_user_id TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (installation_id, discord_user_id)
      );
      CREATE TABLE IF NOT EXISTS online_sessions (
        installation_id UUID PRIMARY KEY REFERENCES activations(installation_id) ON DELETE CASCADE,
        last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
  }

  async ping(): Promise<void> { await this.pool.query('SELECT 1'); }

  async createActivation(token: string, grant: ActivationGrant): Promise<void> {
    await this.pool.query(
      `INSERT INTO activations (installation_id, minecraft_username, username_normalized, owner_discord_id, token_hash, consent, expires_at)
       VALUES ($1, $2, LOWER($2), $3, $4, $5, $6)
       ON CONFLICT (username_normalized) DO UPDATE SET
         installation_id = EXCLUDED.installation_id,
         minecraft_username = EXCLUDED.minecraft_username,
         owner_discord_id = EXCLUDED.owner_discord_id,
         token_hash = EXCLUDED.token_hash,
         consent = EXCLUDED.consent,
         expires_at = EXCLUDED.expires_at,
         created_at = NOW()`,
      [grant.installationId, grant.username, grant.ownerDiscordId, hash(token), grant.consent, new Date(grant.expiresAt)]
    );
    await this.replaceFriends(grant.installationId, grant.consent.delegates);
  }

  async byToken(token: string): Promise<ActivationGrant | undefined> {
    const result = await this.pool.query<ActivationRow>(
      `SELECT installation_id, minecraft_username, owner_discord_id, consent, expires_at
       FROM activations WHERE token_hash = $1 AND expires_at > NOW()`, [hash(token)]);
    return result.rows[0] && this.toGrant(result.rows[0]);
  }

  async byUsername(username: string): Promise<ActivationGrant | undefined> {
    const result = await this.pool.query<ActivationRow>(
      `SELECT installation_id, minecraft_username, owner_discord_id, consent, expires_at
       FROM activations WHERE username_normalized = LOWER($1)`, [username]);
    return result.rows[0] && this.toGrant(result.rows[0]);
  }

  async byOwner(discordId: string): Promise<ActivationGrant | undefined> {
    const result = await this.pool.query<ActivationRow>(
      `SELECT installation_id, minecraft_username, owner_discord_id, consent, expires_at
       FROM activations WHERE owner_discord_id = $1 ORDER BY created_at DESC LIMIT 1`, [discordId]);
    return result.rows[0] && this.toGrant(result.rows[0]);
  }

  async replaceFriends(installationId: string, friendIds: string[]): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM friend_delegates WHERE installation_id = $1', [installationId]);
      for (const friendId of friendIds) {
        await client.query('INSERT INTO friend_delegates (installation_id, discord_user_id) VALUES ($1, $2)', [installationId, friendId]);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  }

  async markOnline(installationId: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO online_sessions (installation_id, last_seen_at) VALUES ($1, NOW())
       ON CONFLICT (installation_id) DO UPDATE SET last_seen_at = NOW()`, [installationId]);
  }

  async markOffline(installationId: string): Promise<void> {
    await this.pool.query('DELETE FROM online_sessions WHERE installation_id = $1', [installationId]);
  }

  async listOnline(): Promise<OnlineUser[]> {
    const result = await this.pool.query<{ installation_id: string; minecraft_username: string; consent: Consent }>(
      `SELECT a.installation_id, a.minecraft_username, a.consent
       FROM online_sessions s JOIN activations a ON a.installation_id = s.installation_id
       WHERE s.last_seen_at > NOW() - INTERVAL '90 seconds'
       ORDER BY a.minecraft_username`);
    return result.rows.map(row => ({ installationId: row.installation_id, username: row.minecraft_username, consent: row.consent }));
  }

  private toGrant(row: ActivationRow): ActivationGrant {
    return {
      installationId: row.installation_id,
      username: row.minecraft_username,
      ownerDiscordId: row.owner_discord_id,
      consent: row.consent,
      expiresAt: row.expires_at.getTime()
    };
  }
}

function hash(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}
