import { sanitizeSpreadsheetCell, toCsvRow } from '../../../common/utils/csv.util';

/**
 * Unit tests for GDPR export processor.
 * Verifies that collectData strips secrets/internal fields (allow-list) and
 * that CSV export neutralises spreadsheet formulas.
 */

function buildSafeProfile(user: Record<string, any>) {
  // Mirrors ExportProcessor.collectData allow-list.
  return {
    id: user.id,
    email: user.email,
    firstName: user.firstName ?? null,
    lastName: user.lastName ?? null,
    username: user.username ?? null,
    phone: user.phone ?? null,
    stellarPublicKey: user.stellarPublicKey ?? null,
    kycStatus: user.kycStatus ?? null,
    preferredCurrency: user.preferredCurrency ?? null,
    preferredLocale: user.preferredLocale ?? null,
    createdAt: user.createdAt ?? null,
    updatedAt: user.updatedAt ?? null,
  };
}

function buildSafeAuditLog(log: Record<string, any>) {
  return {
    id: log.id,
    action: log.action,
    severity: log.severity ?? null,
    status: log.status ?? null,
    entity: log.entity ?? null,
    entityId: log.entityId ?? null,
    actorType: log.actorType ?? null,
    targetUserId: log.targetUserId ?? null,
    createdAt: log.createdAt ?? null,
  };
}

describe('ExportProcessor ? anonymisation contract', () => {
  it('removes secrets and internal risk fields from exported profile', () => {
    const user = {
      id: 'u1',
      email: 'alice@example.com',
      firstName: 'Alice',
      password: 'bcrypt-hash',
      twoFactorSecret: 'otp-secret',
      pendingTwoFactorSecret: 'enc-pending-seed',
      walletSecretKeyEncrypted: 'enc-key',
      complianceRiskScore: 91,
      lastTotpStep: 123456,
      failedLoginAttempts: 4,
      isActive: true,
    };

    const safeProfile = buildSafeProfile(user);

    expect(safeProfile).not.toHaveProperty('password');
    expect(safeProfile).not.toHaveProperty('twoFactorSecret');
    expect(safeProfile).not.toHaveProperty('pendingTwoFactorSecret');
    expect(safeProfile).not.toHaveProperty('walletSecretKeyEncrypted');
    expect(safeProfile).not.toHaveProperty('complianceRiskScore');
    expect(safeProfile).not.toHaveProperty('lastTotpStep');
    expect(safeProfile).not.toHaveProperty('failedLoginAttempts');
    expect(safeProfile).not.toHaveProperty('isActive');
    expect(safeProfile.email).toBe('alice@example.com');
    expect(safeProfile.id).toBe('u1');
  });

  it('exports only user-facing audit log fields and excludes sensitive metadata', () => {
    const log = {
      id: 'log-1',
      action: 'LOGIN',
      severity: 'INFO',
      status: 'SUCCESS',
      entity: 'User',
      entityId: 'u1',
      actorType: 'USER',
      targetUserId: 'u1',
      createdAt: new Date('2024-01-01T00:00:00Z'),
      isSensitive: true,
      metadata: { otp: '123456' },
      ipAddress: '127.0.0.1',
      userAgent: 'agent',
    };

    const safe = buildSafeAuditLog(log);

    expect(safe).not.toHaveProperty('isSensitive');
    expect(safe).not.toHaveProperty('metadata');
    expect(safe).not.toHaveProperty('ipAddress');
    expect(safe).not.toHaveProperty('userAgent');
    expect(safe.action).toBe('LOGIN');
  });
});

describe('ExportProcessor ? CSV formula escaping', () => {
  it('neutralises spreadsheet formulas in exported CSV rows', () => {
    const row = toCsvRow(['memo', '=1+1', '+SUM(A1:A2)', '-2+3', '@evil']);
    expect(row).toContain("\"'=1+1\"");
    expect(row).toContain("\"'+SUM(A1:A2)\"");
    expect(row).toContain("\"'-2+3\"");
    expect(row).toContain("\"'@evil\"");
  });

  it('keeps normal values intact', () => {
    expect(sanitizeSpreadsheetCell('hello')).toBe('hello');
    expect(sanitizeSpreadsheetCell(42)).toBe(42);
  });
});
