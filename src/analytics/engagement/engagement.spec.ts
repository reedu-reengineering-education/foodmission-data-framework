import { BadRequestException } from '@nestjs/common';
import { readFileSync } from 'fs';
import { join } from 'path';
import { EngagementAggregator } from './engagement.aggregator';
import { EngagementAnalyticsService } from './engagement-analytics.service';
import {
  DIMENSION_MATCH,
  ENGAGEMENT_BREAKDOWNS,
  ENGAGEMENT_LABELS,
  ENGAGEMENT_METRICS,
} from './engagement.metrics';
import { addWeeks, toIsoDate, weekStartOf } from './user-week-fact.service';

const d = (iso: string) => new Date(iso);

describe('engagement week alignment', () => {
  it('rounds any time to its ISO week Monday (UTC)', () => {
    expect(toIsoDate(weekStartOf(d('2025-01-06T00:00:00Z')))).toBe(
      '2025-01-06',
    );
    expect(toIsoDate(weekStartOf(d('2025-01-12T23:59:59Z')))).toBe(
      '2025-01-06',
    );
    expect(toIsoDate(weekStartOf(d('2025-01-13T00:00:00Z')))).toBe(
      '2025-01-13',
    );
    expect(toIsoDate(addWeeks(d('2025-01-06T00:00:00Z'), -1))).toBe(
      '2024-12-30',
    );
  });

  it('snapshots the last week that ends on or before periodEnd', () => {
    // periodEnd on a Monday: the week before it is complete.
    let w = EngagementAggregator.window(
      d('2025-01-08T12:00:00Z'),
      d('2025-03-03T00:00:00Z'),
    );
    expect(toIsoDate(w.start)).toBe('2025-01-06');
    expect(toIsoDate(w.asOfWeek)).toBe('2025-02-24');
    expect(toIsoDate(w.end)).toBe('2025-03-03');

    // Mid-week: the current week is not complete yet.
    w = EngagementAggregator.window(
      d('2025-01-06T00:00:00Z'),
      d('2025-03-05T12:00:00Z'),
    );
    expect(toIsoDate(w.asOfWeek)).toBe('2025-02-24');
  });
});

describe('engagement metric catalog', () => {
  it('has unique ids', () => {
    const ids = ENGAGEMENT_METRICS.map((metric) => metric.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('matches every dimension to a published behaviour measure', () => {
    for (const key of Object.values(DIMENSION_MATCH)) {
      expect(ENGAGEMENT_METRICS.map((m) => m.id)).toContain(`behaviour.${key}`);
    }
  });

  it('never splits public data by region', () => {
    expect(ENGAGEMENT_BREAKDOWNS).not.toContain('region');
  });

  it('computes every drop-out metric in the aggregator', () => {
    const sql = readFileSync(
      join(__dirname, 'engagement.aggregator.ts'),
      'utf8',
    );
    for (const metric of ENGAGEMENT_METRICS.filter(
      (m) => m.family === 'dropout',
    )) {
      expect(sql).toContain(`'${metric.id}'`);
    }
  });

  it('has labels for every series and x namespace', () => {
    for (const metric of ENGAGEMENT_METRICS) {
      for (const namespace of [metric.series, metric.xLabels]) {
        if (!namespace || ['cohort', 'dimension'].includes(namespace)) continue;
        expect(ENGAGEMENT_LABELS[namespace]).toBeDefined();
      }
    }
  });
});

describe('EngagementAnalyticsService input validation', () => {
  const service = new EngagementAnalyticsService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );

  it('accepts a comma list of known metrics', () => {
    expect(service.parseMetrics('activeUsers, retention,activeUsers')).toEqual([
      'activeUsers',
      'retention',
    ]);
  });

  it('rejects missing or unknown metrics', () => {
    expect(() => service.parseMetrics('')).toThrow(BadRequestException);
    expect(() => service.parseMetrics('activeUsers,nope')).toThrow(
      'Unknown metric: nope',
    );
  });

  it('allows one breakdown from the public list only', () => {
    expect(service.parseBreakdown(undefined)).toBe('');
    expect(service.parseBreakdown('country')).toBe('country');
    expect(() => service.parseBreakdown('region')).toThrow(BadRequestException);
  });

  it('refuses a period without a complete week', async () => {
    await expect(
      service.generateBatch(
        d('2025-01-07T00:00:00Z'),
        d('2025-01-12T00:00:00Z'),
      ),
    ).rejects.toThrow('complete ISO week');
  });

  it('refuses a periodEnd in a future week', async () => {
    const nextWeek = addWeeks(weekStartOf(new Date()), 1);
    await expect(
      service.generateBatch(d('2025-01-06T00:00:00Z'), nextWeek),
    ).rejects.toThrow('future week');
  });
});
