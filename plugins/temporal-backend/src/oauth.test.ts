/*
 * Copyright 2026 The Backstage Temporal plugin authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { OAuthTokenProvider } from './oauth';

const config = {
  tokenUrl: 'https://keycloak.example.com/token',
  clientId: 'backstage',
  clientSecret: 'super-secret',
};

function tokenResponse(token: string, expiresIn = 300, status = 200): Response {
  return new Response(
    JSON.stringify({ access_token: token, expires_in: expiresIn }),
    { status },
  );
}

describe('OAuthTokenProvider', () => {
  it('posts client credentials as a form and shares the cached token', async () => {
    const fetchMock = jest.fn().mockResolvedValue(tokenResponse('token-one'));
    const provider = new OAuthTokenProvider(config, fetchMock);
    try {
      await expect(
        Promise.all([provider.getToken(), provider.getToken()]),
      ).resolves.toEqual(['token-one', 'token-one']);
      await expect(provider.getToken()).resolves.toBe('token-one');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe(config.tokenUrl);
      expect(init).toMatchObject({
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
      });
      expect(init.body).toBeInstanceOf(URLSearchParams);
      expect(init.body.toString()).toBe(
        'grant_type=client_credentials&client_id=backstage&client_secret=super-secret',
      );
      expect(provider.currentToken()).toBe('token-one');
    } finally {
      provider.close();
    }
  });

  it('refreshes at the safety margin and coalesces concurrent refreshes', async () => {
    let now = 0;
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(tokenResponse('token-one', 100))
      .mockResolvedValueOnce(tokenResponse('token-two', 100));
    const provider = new OAuthTokenProvider(config, fetchMock, () => now);
    try {
      await expect(provider.getToken()).resolves.toBe('token-one');
      now = 89_999;
      await expect(provider.getToken()).resolves.toBe('token-one');
      expect(fetchMock).toHaveBeenCalledTimes(1);

      now = 90_000;
      await expect(
        Promise.all([provider.getToken(), provider.getToken()]),
      ).resolves.toEqual(['token-two', 'token-two']);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(provider.currentToken()).toBe('token-two');
    } finally {
      provider.close();
    }
  });

  it('sanitizes HTTP and network errors and retries after a failure', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(new Response('super-secret', { status: 401 }))
      .mockRejectedValueOnce(new Error('network failed with super-secret'))
      .mockResolvedValueOnce(tokenResponse('recovered'));
    const provider = new OAuthTokenProvider(config, fetchMock);
    const errors: string[] = [];
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await provider.getToken();
        } catch (error) {
          errors.push((error as Error).message);
        }
      }
      expect(errors).toEqual([
        'OAuth token request failed with HTTP 401',
        'OAuth token request failed',
      ]);
      expect(errors.join(' ')).not.toContain(config.clientSecret);
      await expect(provider.getToken()).resolves.toBe('recovered');
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      provider.close();
    }
  });

  it('clears its refresh timer on close', async () => {
    jest.useFakeTimers();
    const provider = new OAuthTokenProvider(
      config,
      jest.fn().mockResolvedValue(tokenResponse('token-one')),
    );
    try {
      await provider.getToken();
      expect(jest.getTimerCount()).toBe(1);
      provider.close();
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      provider.close();
      jest.useRealTimers();
    }
  });
});
