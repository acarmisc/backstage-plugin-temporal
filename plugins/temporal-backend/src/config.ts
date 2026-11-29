/*
 * Copyright 2026 The Backstage Temporal plugin authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Config } from '@backstage/config';
import { DEFAULT_REDACTION_PATTERNS } from './redact';

export interface OAuthConfig {
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
}

export interface ClusterConfig {
  name: string;
  address: string;
  namespaces: string[];
  tls: boolean;
  tlsServerName?: string;
  tlsCaData?: string;
  apiKey?: string;
  oauth?: OAuthConfig;
  uiBaseUrl?: string;
  streamPrefix: string;
  workflowTypes: string[];
}

export interface TemporalConfig {
  clusters: ClusterConfig[];
  cacheTtlMs: number;
  redaction: { patterns: string[]; maxTailLength: number };
}

export function readTemporalConfig(config: Config): TemporalConfig {
  const root = config.getOptionalConfig('temporal');
  const clusters = (root?.getOptionalConfigArray('clusters') ?? []).map(
    (cluster): ClusterConfig => {
      const name = cluster.getString('name');
      const namespaces = cluster.getStringArray('namespaces');
      if (namespaces.length === 0) {
        throw new Error(`temporal cluster "${name}": namespaces must not be empty`);
      }
      const tls = cluster.getOptionalBoolean('tls.enabled') ?? false;
      const tlsServerName = cluster.getOptionalString('tls.serverName');
      const tlsCaData = cluster.getOptionalString('tls.caData');
      if (!tls && (tlsServerName || tlsCaData)) {
        throw new Error(`temporal cluster "${name}": tls.enabled is required for TLS options`);
      }
      const apiKey = cluster.getOptionalString('apiKey');
      const oauthConfig = cluster.getOptionalConfig('oauth');
      if (oauthConfig && apiKey !== undefined) {
        throw new Error(`temporal cluster "${name}": oauth and apiKey are mutually exclusive`);
      }
      if (oauthConfig && !tls) {
        throw new Error(`temporal cluster "${name}": tls.enabled is required for oauth`);
      }
      const oauth = oauthConfig
        ? {
            tokenUrl: oauthConfig.getString('tokenUrl'),
            clientId: oauthConfig.getString('clientId'),
            clientSecret: oauthConfig.getString('clientSecret'),
          }
        : undefined;
      return {
        name,
        address: cluster.getString('address'),
        namespaces,
        tls,
        tlsServerName,
        tlsCaData,
        apiKey,
        oauth,
        uiBaseUrl: cluster.getOptionalString('uiBaseUrl'),
        streamPrefix: cluster.getOptionalString('streamPrefix') ?? 'stream/',
        workflowTypes: cluster.getOptionalStringArray('workflowTypes') ?? [
          'StreamWorkflow',
        ],
      };
    },
  );

  const names = clusters.map(cluster => cluster.name);
  if (new Set(names).size !== names.length) {
    throw new Error('temporal clusters must have unique names');
  }

  return {
    clusters,
    cacheTtlMs: (root?.getOptionalNumber('cache.ttlSeconds') ?? 10) * 1000,
    redaction: {
      patterns:
        root?.getOptionalStringArray('redaction.patterns') ?? DEFAULT_REDACTION_PATTERNS,
      maxTailLength: root?.getOptionalNumber('redaction.maxTailLength') ?? 2000,
    },
  };
}
