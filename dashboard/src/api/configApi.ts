import { request, requestVoid } from './request';
import type { Agent, AgentScope, User, UserRole } from './types';
import type { OpenAIConfigResponse } from '../../../src/shared/embeddings';

export const configApi = {
  listOidcLinks(): Promise<Array<{ issuer: string; subject: string; email: string }>> {
    return request("/api/config/oidc-links");
  },

  decideOidcLink(body: { issuer: string; subject: string; confirm: boolean }): Promise<{ ok: boolean }> {
    return request("/api/config/oidc-links", { method: "POST", body: JSON.stringify(body) });
  },
  listUsers(): Promise<User[]> {
    return request('/api/config/users');
  },

  addUser(body: { email: string; display_name?: string; role: UserRole }): Promise<User> {
    return request('/api/config/users', { method: 'POST', body: JSON.stringify(body) });
  },

  updateUser(id: string, body: { role?: UserRole; is_active?: boolean }): Promise<User> {
    return request(`/api/config/users/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
  },

  listAgents(): Promise<Agent[]> {
    return request('/api/config/agents');
  },

  createAgent(body: { agent_id: string; display_name?: string; scope: AgentScope; access_scope?: 'all' | 'branches' }): Promise<Agent & { secret?: string }> {
    return request('/api/config/agents', { method: 'POST', body: JSON.stringify(body) });
  },

  reissueSecret(id: string): Promise<{ secret: string }> {
    return request(`/api/config/agents/${id}/reissue`, { method: 'POST' });
  },

  deleteAgent(id: string): Promise<void> {
    return requestVoid(`/api/config/agents/${id}`, { method: "DELETE" });
  },

  updateAgent(id: string, body: { is_active?: boolean; scope?: AgentScope }): Promise<Agent> {
    return request(`/api/config/agents/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
  },

  getEnv(): Promise<Record<string, string>> {
    return request('/api/config/env');
  },

  getOpenAIConfig(): Promise<OpenAIConfigResponse> {
    return request('/api/config/openai');
  },

  putOpenAIKey(api_key: string): Promise<{ key: { configured: boolean; last_saved_at: string | null } }> {
    return request('/api/config/openai/key', { method: 'PUT', body: JSON.stringify({ api_key }) });
  },

  deleteOpenAIKey(): Promise<{ key: { configured: boolean; last_saved_at: string | null } }> {
    return request('/api/config/openai/key', { method: 'DELETE' });
  },

  putEnv(entries: { key: string; value: string }[]): Promise<{ ok: boolean }> {
    return request('/api/config/env', { method: 'PUT', body: JSON.stringify(entries) });
  },

  migrateToPostgres(): Promise<{ ok: boolean; message?: string }> {
    return request('/api/config/migrate-to-pg', { method: 'POST' });
  },

  testDbConnection(connectionString: string): Promise<{ ok: boolean; error?: string }> {
    return request('/api/config/db-test', {
      method: 'POST',
      body: JSON.stringify({ connectionString }),
    });
  },

  getDbInfo(): Promise<{
    dbType: string;
    sqliteFile: string;
    sqliteFileExists: boolean;
    deprecatedFileExists: boolean;
  }> {
    return request('/api/config/db-info');
  },
};
