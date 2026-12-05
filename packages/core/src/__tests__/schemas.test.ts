import { describe, it, expect } from 'vitest';
import { SlugSchema, ProfileNameSchema, R2BucketInputSchema } from '../schemas.js';

describe('schemas', () => {
  it('rejects shell metacharacters in slugs and profile names', () => {
    expect(SlugSchema.safeParse('my-vm_01').success).toBe(true);
    expect(SlugSchema.safeParse('vm; rm -rf /').success).toBe(false);
    expect(ProfileNameSchema.safeParse('pro_2').success).toBe(true);
    expect(ProfileNameSchema.safeParse('../evil').success).toBe(false);
  });

  it('applies defaults on R2BucketInputSchema', () => {
    const parsed = R2BucketInputSchema.parse({
      label: 'Primary',
      accountId: 'acc123',
      bucketName: 'ragy-bucket',
      accessKeyId: 'ak',
      secretAccessKey: 'sk',
    });
    expect(parsed.quotaLimitGB).toBe(9.5);
    expect(parsed.softThresholdPct).toBe(85);
    expect(parsed.retentionPolicy.keepLast).toBe(10);
  });
});
