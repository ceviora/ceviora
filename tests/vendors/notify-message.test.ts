// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
  assertSingleLine,
  describeVendorIncident,
} from '@/app/lib/vendors/notify';
import {
  processVendorIncidentJob,
  vendorIncidentEnabled,
} from '@/app/workers/vendor-incident-worker';
import { vendorIncidentFlags } from '@/app/lib/vendors/flags';
import { notificationTypes } from '@/app/lib/notifications/user-notifications';
import { buildVisibleRule } from '@/app/lib/notifications/user-notification-queries';
import { isSafeNotificationLink } from '@/app/lib/notifications/link';

const base = {
  vendorName: 'Acme',
  title: 'Acme confirms unauthorized access',
  sourceUrl: 'https://blog.example.com/a',
  incidentId: '11111111-1111-4111-8111-111111111111',
  teamId: '22222222-2222-4222-8222-222222222222',
  domains: ['blog.example.com'],
  steps: [
    { text: 'Rotate the token', url: 'https://blog.example.com/console' },
  ],
};

describe('describeVendorIncident', () => {
  it('has a one-line subject and a relative in-app link that passes the link check', () => {
    const m = describeVendorIncident({ ...base, confidence: 'confirmed' });
    expect(m.subject).not.toMatch(/[\r\n]/);
    expect(m.inAppTitle).not.toMatch(/[\r\n]/);
    expect(m.path.startsWith('/')).toBe(true);
    expect(isSafeNotificationLink(m.path)).toBe(true);
    expect(m.path).toBe(
      `/dashboard/vendors?team=${base.teamId}&incident=${base.incidentId}`
    );
  });

  it('SEC-1: a confirmed incident links only to a source on the vendor domains (no phishing link in the e-mail)', () => {
    const phishing = describeVendorIncident({
      ...base,
      sourceUrl: 'https://evil.example/x',
      confidence: 'confirmed',
    });
    expect(phishing.text).not.toContain('evil.example');
    expect(phishing.html).not.toContain('evil.example');
    expect(phishing.inAppBody).not.toContain('evil.example');
    const lookalike = describeVendorIncident({
      ...base,
      sourceUrl: 'https://blog.example.com.evil.test/x',
      confidence: 'confirmed',
    });
    expect(lookalike.text).not.toContain('evil.test');
    const userinfo = describeVendorIncident({
      ...base,
      sourceUrl: 'https://blog.example.com@evil.example/x',
      confidence: 'confirmed',
    });
    expect(userinfo.text).not.toContain('evil.example');
    const own = describeVendorIncident({ ...base, confidence: 'confirmed' });
    expect(own.text).toContain('https://blog.example.com/a');
  });

  it('keeps a CRLF in a vendor name or title out of the subject and the body lines (header injection)', () => {
    const m = describeVendorIncident({
      ...base,
      vendorName: 'Acme\r\nBcc: attacker@example.com',
      title: 'x\r\nBcc: attacker@example.com',
      confidence: 'confirmed',
    });
    expect(m.subject).not.toMatch(/[\r\n]/);
    expect(m.text.split('\n').some(l => l.startsWith('Bcc:'))).toBe(false);
  });

  it('refuses a header value with CR or LF', () => {
    expect(() => assertSingleLine('a\nb')).toThrow();
    expect(() => assertSingleLine('a\rb')).toThrow();
    expect(assertSingleLine('ab')).toBe('ab');
  });

  it('escapes HTML in the html body (and the plain text is not HTML)', () => {
    const m = describeVendorIncident({
      ...base,
      title: '<img src=x onerror=alert(1)>',
      confidence: 'confirmed',
    });
    expect(m.html).not.toContain('<img');
    expect(m.html).toContain('&lt;img');
    expect(m.text).toContain('<img');
  });

  it('does not link a source URL that is not https', () => {
    const m = describeVendorIncident({
      ...base,
      sourceUrl: 'javascript:alert(1)',
      confidence: 'confirmed',
    });
    expect(m.text).not.toContain('javascript:');
    expect(m.text).not.toContain('Source:');
  });

  it('says suspected is unconfirmed, and confirmed is not', () => {
    expect(
      describeVendorIncident({ ...base, confidence: 'suspected' }).subject
    ).toContain('unconfirmed');
    expect(
      describeVendorIncident({ ...base, confidence: 'confirmed' }).subject
    ).not.toContain('unconfirmed');
  });

  it('lists the steps as text with their URLs', () => {
    const m = describeVendorIncident({ ...base, confidence: 'confirmed' });
    expect(m.text).toContain('1. Rotate the token');
    expect(m.text).toContain('https://blog.example.com/console');
  });
});

describe('notification type registration', () => {
  it('registers vendor.incident.detected for team members, with strict metadata', () => {
    const def = notificationTypes['vendor.incident.detected'];
    expect(def.access).toBe('team-member');
    expect(def.schema.safeParse({ teamId: 't', incidentId: 'i' }).success).toBe(
      true
    );
    expect(
      def.schema.safeParse({ teamId: 't', incidentId: 'i', extra: 1 }).success
    ).toBe(false);
    expect(def.schema.safeParse({ teamId: 't' }).success).toBe(false);
  });

  it('builds a visibility rule that reads the team from the metadata and the membership of the user', () => {
    const rule = buildVisibleRule({
      'vendor.incident.detected': { access: 'team-member' },
    });
    const sql = rule.sql;
    expect(sql).toContain('team_members');
    expect(sql).toContain('"leftAt" IS NULL');
    expect(sql).toContain("metadata->>'teamId'");
  });
});

describe('the scheduled job and its switch', () => {
  it('is off unless the value is exactly true', () => {
    expect(vendorIncidentEnabled({})).toBe(false);
    for (const v of ['', '1', 'TRUE', 'yes', 'false', ' true']) {
      expect(
        vendorIncidentEnabled({
          VENDOR_INCIDENT_JOB_ENABLED: v,
        } as NodeJS.ProcessEnv)
      ).toBe(false);
    }
    expect(
      vendorIncidentEnabled({
        VENDOR_INCIDENT_JOB_ENABLED: 'true',
      } as NodeJS.ProcessEnv)
    ).toBe(true);
  });

  it('has two independent switches: the fetch needs the job, and the job does not need the fetch', () => {
    expect(vendorIncidentFlags({})).toEqual({ job: false, fetch: false });
    expect(
      vendorIncidentFlags({
        VENDOR_INCIDENT_FETCH_ENABLED: 'true',
      } as NodeJS.ProcessEnv)
    ).toEqual({ job: false, fetch: false });
    expect(
      vendorIncidentFlags({
        VENDOR_INCIDENT_JOB_ENABLED: 'true',
      } as NodeJS.ProcessEnv)
    ).toEqual({ job: true, fetch: false });
    expect(
      vendorIncidentFlags({
        VENDOR_INCIDENT_JOB_ENABLED: 'true',
        VENDOR_INCIDENT_FETCH_ENABLED: 'true',
      } as NodeJS.ProcessEnv)
    ).toEqual({ job: true, fetch: true });
    expect(
      vendorIncidentFlags({
        VENDOR_INCIDENT_JOB_ENABLED: 'true',
        VENDOR_INCIDENT_FETCH_ENABLED: '1',
      } as NodeJS.ProcessEnv).fetch
    ).toBe(false);
  });

  it('does nothing when off: no database, no fetch', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    expect(await processVendorIncidentJob({} as NodeJS.ProcessEnv)).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});
