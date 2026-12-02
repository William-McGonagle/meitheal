import { describe, expect, it } from 'vitest';
import {
  mapBadgeVariant,
  mapButtonVariant,
  mapGap,
  mapGapRequired,
  mapImageSizePx,
  mapSize,
  mapTextVariant,
  mapToneToBannerStatus,
  mapToneToTextColor,
  gridColumnClass,
} from '../src/remote-ui/tokens';

describe('token mapping', () => {
  it('maps gap tokens to Astryx spacing steps', () => {
    expect(mapGap('none')).toBe(0);
    expect(mapGap('xs')).toBe(1);
    expect(mapGap('sm')).toBe(2);
    expect(mapGap('md')).toBe(3);
    expect(mapGap('lg')).toBe(5);
    expect(mapGap('xl')).toBe(8);
    expect(mapGap(undefined)).toBeUndefined();
    expect(mapGapRequired(undefined, 4)).toBe(4);
  });

  it('maps button danger → destructive', () => {
    expect(mapButtonVariant('danger')).toBe('destructive');
    expect(mapButtonVariant('primary')).toBe('primary');
    expect(mapButtonVariant(undefined)).toBe('secondary');
  });

  it('maps badge accents/danger', () => {
    expect(mapBadgeVariant('danger')).toBe('error');
    expect(mapBadgeVariant('accent')).toBe('info');
    expect(mapBadgeVariant('success')).toBe('success');
    expect(mapBadgeVariant(undefined)).toBe('neutral');
  });

  it('maps tones to banner statuses', () => {
    expect(mapToneToBannerStatus('danger')).toBe('error');
    expect(mapToneToBannerStatus('warning')).toBe('warning');
    expect(mapToneToBannerStatus('success')).toBe('success');
    expect(mapToneToBannerStatus('neutral')).toBe('info');
    expect(mapToneToBannerStatus(undefined)).toBe('info');
  });

  it('maps text variants and tone colors', () => {
    expect(mapTextVariant('muted')).toEqual({ type: 'body', color: 'secondary' });
    expect(mapTextVariant('label')).toEqual({ type: 'label' });
    expect(mapToneToTextColor('danger')).toBe('secondary');
    expect(mapToneToTextColor(undefined)).toBeUndefined();
  });

  it('maps size tokens', () => {
    expect(mapSize('sm')).toBe('sm');
    expect(mapSize(undefined)).toBe('md');
    expect(mapImageSizePx('sm')).toBe(64);
    expect(mapImageSizePx('lg')).toBe(256);
    expect(mapImageSizePx(undefined)).toBe(128);
  });

  it('builds host grid column classes from tokens only', () => {
    expect(gridColumnClass(3)).toBe('rui-grid-cols-3');
    expect(gridColumnClass(99)).toBe('rui-grid-cols-12');
    expect(gridColumnClass(0)).toBe('rui-grid-cols-1');
  });
});
