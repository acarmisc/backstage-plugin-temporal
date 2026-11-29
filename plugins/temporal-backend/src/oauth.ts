/*
 * Copyright 2026 The Backstage Temporal plugin authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { OAuthConfig } from './config';

const RETRY_DELAY_MS = 30_000;

/** Caches a client-credentials token and refreshes it before expiry. */
export class OAuthTokenProvider {
  private token?: string;
  private refreshAt = 0;
  private pending?: Promise<string>;
  private timer?: NodeJS.Timeout;
  private closed = false;

  constructor(
    private readonly config: OAuthConfig,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  currentToken(): string {
    if (!this.token) {
      throw new Error('OAuth token has not been initialized');
    }
    return this.token;
  }

  async getToken(): Promise<string> {
    if (this.token && this.now() < this.refreshAt) {
      return this.token;
    }
    return this.refresh();
  }

  close(): void {
    this.closed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private refresh(): Promise<string> {
    if (!this.pending) {
      this.pending = this.requestToken()
        .then(({ token, lifetimeMs }) => {
          this.token = token;
          const marginMs = Math.min(60_000, lifetimeMs / 10);
          const refreshInMs = lifetimeMs - marginMs;
          this.refreshAt = this.now() + refreshInMs;
          this.schedule(refreshInMs);
          return token;
        })
        .finally(() => {
          this.pending = undefined;
        });
    }
    return this.pending;
  }

  private schedule(delayMs: number): void {
    if (this.closed) {
      return;
    }
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.refresh().catch(() => this.schedule(RETRY_DELAY_MS));
    }, delayMs);
    this.timer.unref();
  }

  private async requestToken(): Promise<{ token: string; lifetimeMs: number }> {
    let response: Response;
    try {
      response = await this.fetchFn(this.config.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: this.config.clientId,
          client_secret: this.config.clientSecret,
        }),
      });
    } catch {
      throw new Error('OAuth token request failed');
    }
    if (!response.ok) {
      throw new Error(
        `OAuth token request failed with HTTP ${response.status}`,
      );
    }

    let body: { access_token?: unknown; expires_in?: unknown };
    try {
      body = await response.json();
    } catch {
      throw new Error('OAuth token endpoint returned an invalid response');
    }
    if (
      typeof body.access_token !== 'string' ||
      body.access_token.length === 0 ||
      typeof body.expires_in !== 'number' ||
      !Number.isFinite(body.expires_in) ||
      body.expires_in <= 0
    ) {
      throw new Error('OAuth token endpoint returned an invalid response');
    }
    return { token: body.access_token, lifetimeMs: body.expires_in * 1000 };
  }
}
