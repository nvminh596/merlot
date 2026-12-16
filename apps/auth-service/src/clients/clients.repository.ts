import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { hashClientSecret } from './client-secret';

export interface ApiClient {
  clientId: string;
  secretHash: string;
  scopes: string[];
}

export interface SeedClient {
  clientId: string;
  name?: string;
  secret: string;
  scopes: string[];
}

@Injectable()
export class ClientsRepository {
  constructor(private readonly db: DataSource) {}

  async findActive(clientId: string): Promise<ApiClient | null> {
    const rows: ApiClient[] = await this.db.query(
      `SELECT client_id AS "clientId", secret_hash AS "secretHash", scopes
         FROM auth.api_clients WHERE client_id = $1 AND is_active`,
      [clientId],
    );
    return rows[0] ?? null;
  }

  /** Upserts clients from config so the env stays the source of truth for dev/demo clients. */
  async upsert(clients: SeedClient[]): Promise<void> {
    for (const c of clients) {
      await this.db.query(
        `INSERT INTO auth.api_clients (client_id, secret_hash, name, scopes)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (client_id) DO UPDATE
           SET secret_hash = EXCLUDED.secret_hash, name = EXCLUDED.name,
               scopes = EXCLUDED.scopes, is_active = true, updated_at = now()`,
        [c.clientId, await hashClientSecret(c.secret), c.name ?? c.clientId, c.scopes],
      );
    }
  }
}
