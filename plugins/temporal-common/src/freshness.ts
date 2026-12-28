/*
 * Copyright 2026 The Backstage Temporal plugin authors
 * SPDX-License-Identifier: Apache-2.0
 */

export type Freshness = 'fresh' | 'stale' | 'old' | 'never';

/**
 * Age of the last successful run, in hours, against two thresholds.
 * Used for streams without a known schedule; scheduled ones use `thresholdsFor`.
 */
export const DEFAULT_FRESHNESS = { warnHours: 24, failHours: 48 };

/** Thresholds from the schedule: late after 1.5 intervals, old after 2.5, never under 2 hours. */
export function thresholdsFor(intervalSeconds: number | undefined) {
  if (!intervalSeconds) return DEFAULT_FRESHNESS;
  const hours = intervalSeconds / 3600;
  return { warnHours: Math.max(2, hours * 1.5), failHours: Math.max(4, hours * 2.5) };
}

export function freshnessOf(
  lastSuccessAt: string | undefined,
  now: Date = new Date(),
  thresholds = DEFAULT_FRESHNESS,
): { freshness: Freshness; ageHours?: number } {
  if (!lastSuccessAt) {
    return { freshness: 'never' };
  }
  const ageHours = (now.getTime() - new Date(lastSuccessAt).getTime()) / 3_600_000;
  if (ageHours >= thresholds.failHours) {
    return { freshness: 'old', ageHours };
  }
  if (ageHours >= thresholds.warnHours) {
    return { freshness: 'stale', ageHours };
  }
  return { freshness: 'fresh', ageHours };
}

/** "3 h ago", "2 d ago", "just now" */
export function ageText(ageHours: number): string {
  if (ageHours < 1) return 'just now';
  if (ageHours < 48) return `${Math.floor(ageHours)} h ago`;
  return `${Math.floor(ageHours / 24)} d ago`;
}
