import { randomBytes } from 'node:crypto';
import { PASSWORD_HASH_COST } from './password-cost';
import {
  comparePassword,
  hashPassword as hashInHasher,
  isPasswordHasherUnavailable,
} from './password-hasher';
import { authLogger } from '@/app/lib/monitoring/logger';
import { prisma } from '@/app/lib/prisma';
import { AuditService } from '../services/audit';
import {
  cutOffFor,
  lockUser,
  revokeAllSessions,
} from '@/app/api/_lib/auth/session-store';

export interface PasswordPolicy {
  minLength: number;
  requireUppercase: boolean;
  requireLowercase: boolean;
  requireNumbers: boolean;
  requireSpecialChars: boolean;
  preventReuse: number; // Number of previous passwords to check
  maxAge: number; // Days before password expires
  minAge: number; // Minimum days before password can be changed
}

export const DEFAULT_PASSWORD_POLICY: PasswordPolicy = {
  minLength: 12,
  requireUppercase: true,
  requireLowercase: true,
  requireNumbers: true,
  requireSpecialChars: true,
  preventReuse: 5,
  maxAge: 90,
  minAge: 1,
};

export { PASSWORD_HASH_COST };

// The hash that a login for an account that does not exist is checked against, made on first use (never at import)
let spendHash: Promise<string> | null = null;

export class PasswordService {
  /**
   * Validate password against policy
   */
  static validatePassword(
    password: string,
    policy: PasswordPolicy = DEFAULT_PASSWORD_POLICY
  ): {
    valid: boolean;
    errors: string[];
  } {
    const errors: string[] = [];

    // Check minimum length
    if (password.length < policy.minLength) {
      errors.push(
        `Password must be at least ${policy.minLength} characters long`
      );
    }

    // Check uppercase requirement
    if (policy.requireUppercase && !/[A-Z]/.test(password)) {
      errors.push('Password must contain at least one uppercase letter');
    }

    // Check lowercase requirement
    if (policy.requireLowercase && !/[a-z]/.test(password)) {
      errors.push('Password must contain at least one lowercase letter');
    }

    // Check number requirement
    if (policy.requireNumbers && !/\d/.test(password)) {
      errors.push('Password must contain at least one number');
    }

    // Check special character requirement
    if (
      policy.requireSpecialChars &&
      !/[!@#$%^&*(),.?":{}|<>]/.test(password)
    ) {
      errors.push('Password must contain at least one special character');
    }

    // Check for common patterns
    const commonPatterns = [
      /^(.)\1+$/, // All same character
      /^(012|123|234|345|456|567|678|789|890)+$/, // Sequential numbers
      /^(abc|bcd|cde|def|efg|fgh|ghi|hij|ijk|jkl|klm|lmn|mno|nop|opq|pqr|qrs|rst|stu|tuv|uvw|vwx|wxy|xyz)+$/i, // Sequential letters
      /^(qwerty|asdfgh|zxcvbn)+$/i, // Keyboard patterns
    ];

    for (const pattern of commonPatterns) {
      if (pattern.test(password)) {
        errors.push('Password contains common patterns and is too predictable');
        break;
      }
    }

    return {
      valid: errors.length === 0,
      errors,
    };
  }

  /**
   * Calculate password strength score
   */
  static calculateStrength(password: string): {
    score: number; // 0-100
    level: 'weak' | 'fair' | 'good' | 'strong' | 'very-strong';
    feedback: string[];
  } {
    let score = 0;
    const feedback: string[] = [];

    // Length scoring
    if (password.length >= 8) score += 10;
    if (password.length >= 12) score += 10;
    if (password.length >= 16) score += 10;
    if (password.length >= 20) score += 10;

    // Character diversity
    if (/[a-z]/.test(password)) score += 10;
    if (/[A-Z]/.test(password)) score += 10;
    if (/\d/.test(password)) score += 10;
    if (/[!@#$%^&*(),.?":{}|<>]/.test(password)) score += 15;
    if (/[^a-zA-Z0-9!@#$%^&*(),.?":{}|<>]/.test(password)) score += 15; // Other special chars

    // Entropy bonus
    const uniqueChars = new Set(password).size;
    if (uniqueChars >= 10) score += 10;

    // Determine level
    let level: 'weak' | 'fair' | 'good' | 'strong' | 'very-strong';
    if (score < 30) {
      level = 'weak';
      feedback.push(
        'Consider using a longer password with more character variety'
      );
    } else if (score < 50) {
      level = 'fair';
      feedback.push('Add more character types to improve strength');
    } else if (score < 70) {
      level = 'good';
      feedback.push('Good password, consider adding more special characters');
    } else if (score < 90) {
      level = 'strong';
      feedback.push('Strong password');
    } else {
      level = 'very-strong';
      feedback.push('Excellent password strength');
    }

    return { score: Math.min(100, score), level, feedback };
  }

  /**
   * Hash password
   */
  static async hashPassword(password: string): Promise<string> {
    return hashInHasher(password, PASSWORD_HASH_COST);
  }

  /**
   * Verify password
   */
  static async verifyPassword(
    password: string,
    hash: string
  ): Promise<boolean> {
    return comparePassword(password, hash);
  }

  /**
   * Spend the time of a password check when there is no hash to check against (an email with no account, a deleted
   * account), so the response does not tell that the account is missing by being fast (CWE-208). The result is not
   * used and it throws only when the password hasher is unavailable (the caller answers 503); any other failure here
   * is swallowed, it must not turn a 401 into a 500.
   */
  static async spendPasswordCheck(password: string): Promise<void> {
    try {
      spendHash ??= this.hashPassword(randomBytes(32).toString('base64'));
      const hash = await spendHash.catch((error: unknown) => {
        // The hash itself failed: the next call makes it again. An unavailable comparison keeps the hash; any other
        // failure of the comparison makes it again (below)
        spendHash = null;
        throw error;
      });
      await comparePassword(password, hash);
    } catch (error) {
      // An unavailable hasher is not swallowed: the caller answers 503 (a swallowed one would make a fast 401)
      if (isPasswordHasherUnavailable(error)) throw error;
      // Nothing from the input is logged; the next call makes the hash again
      authLogger.warn('Password check spend failed', {}, error as Error);
      spendHash = null;
    }
  }

  /**
   * Change user password
   */
  static async changePassword(
    userId: string,
    currentPassword: string,
    newPassword: string,
    ipAddress?: string
  ): Promise<{
    success: boolean;
    errors?: string[];
    /** Set when the current password did not match (the caller counts these: brute force on a stolen session). */
    reason?: 'invalid-current-password';
  }> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        passwordHash: true,
        passwordChangedAt: true,
      },
    });

    if (!user) {
      return { success: false, errors: ['User not found'] };
    }

    // Verify current password
    const currentValid = await this.verifyPassword(
      currentPassword,
      user.passwordHash
    );
    if (!currentValid) {
      await AuditService.logSecurityEvent(
        'PASSWORD_CHANGED',
        userId,
        { success: false, reason: 'Invalid current password' },
        ipAddress
      );
      return {
        success: false,
        errors: ['Current password is incorrect'],
        reason: 'invalid-current-password',
      };
    }

    // Check minimum age
    if (user.passwordChangedAt) {
      const daysSinceChange = Math.floor(
        (Date.now() - user.passwordChangedAt.getTime()) / (1000 * 60 * 60 * 24)
      );
      if (daysSinceChange < DEFAULT_PASSWORD_POLICY.minAge) {
        return {
          success: false,
          errors: [
            `Password can only be changed once every ${DEFAULT_PASSWORD_POLICY.minAge} day(s)`,
          ],
        };
      }
    }

    // Validate new password
    const validation = this.validatePassword(newPassword);
    if (!validation.valid) {
      return { success: false, errors: validation.errors };
    }

    // Check if new password is same as current
    const sameAsCurrentd = await this.verifyPassword(
      newPassword,
      user.passwordHash
    );
    if (sameAsCurrentd) {
      return {
        success: false,
        errors: ['New password must be different from current password'],
      };
    }

    // Hash new password and update
    const newHash = await this.hashPassword(newPassword);
    await this.storePassword(userId, newHash);

    await AuditService.logSecurityEvent(
      'PASSWORD_CHANGED',
      userId,
      { success: true },
      ipAddress
    );

    return { success: true };
  }

  /**
   * Write the new hash and `passwordChangedAt`, and end every Session row of the user, in one transaction: a refresh
   * token must not outlive the old password, and a failure of either must not leave the other done. Access tokens are
   * rejected by `passwordChangedAt`.
   */
  private static async storePassword(
    userId: string,
    passwordHash: string
  ): Promise<void> {
    await prisma.$transaction(async tx => {
      // the same lock order as a sign-out (user, then session), and the time taken after the lock
      await lockUser(tx, userId);
      const now = new Date();
      await tx.user.update({
        where: { id: userId },
        data: { passwordHash, passwordChangedAt: now },
      });
      await revokeAllSessions(userId, now, tx);
      // A refresh that committed its rotation just before holds a row whose lastActivity (the iat of the access token
      // it issued) can be after `now`, whether or not this transaction revoked the row: the cut-off covers it, read after the revocation like a sign-out does
      const cutOff = await cutOffFor(tx, { userId }, now, true);
      if (cutOff > now) {
        await tx.user.update({
          where: { id: userId },
          data: { passwordChangedAt: cutOff },
        });
      }
    });
  }

  /**
   * Force password reset
   */
  static async forcePasswordReset(
    userId: string,
    newPassword: string,
    adminUserId: string,
    ipAddress?: string
  ): Promise<{
    success: boolean;
    errors?: string[];
  }> {
    // Validate new password
    const validation = this.validatePassword(newPassword);
    if (!validation.valid) {
      return { success: false, errors: validation.errors };
    }

    // Hash and update
    const newHash = await this.hashPassword(newPassword);
    await this.storePassword(userId, newHash);

    await AuditService.log({
      userId: adminUserId,
      action: 'PASSWORD_RESET_FORCED',
      resource: 'user',
      resourceId: userId,
      ipAddress,
    });

    return { success: true };
  }

  /**
   * Check if password needs to be changed
   */
  static async checkPasswordExpiry(userId: string): Promise<{
    expired: boolean;
    daysRemaining?: number;
  }> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { passwordChangedAt: true },
    });

    if (!user || !user.passwordChangedAt) {
      return { expired: true };
    }

    const daysSinceChange = Math.floor(
      (Date.now() - user.passwordChangedAt.getTime()) / (1000 * 60 * 60 * 24)
    );

    const daysRemaining = DEFAULT_PASSWORD_POLICY.maxAge - daysSinceChange;

    return {
      expired: daysRemaining <= 0,
      daysRemaining: Math.max(0, daysRemaining),
    };
  }

  /**
   * Generate secure random password
   */
  static generateSecurePassword(length: number = 16): string {
    const uppercase = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const lowercase = 'abcdefghijklmnopqrstuvwxyz';
    const numbers = '0123456789';
    const special = '!@#$%^&*()_+-=[]{}|;:,.<>?';
    const all = uppercase + lowercase + numbers + special;

    let password = '';

    // Ensure at least one character from each category
    password += uppercase[Math.floor(Math.random() * uppercase.length)];
    password += lowercase[Math.floor(Math.random() * lowercase.length)];
    password += numbers[Math.floor(Math.random() * numbers.length)];
    password += special[Math.floor(Math.random() * special.length)];

    // Fill the rest randomly
    for (let i = password.length; i < length; i++) {
      password += all[Math.floor(Math.random() * all.length)];
    }

    // Shuffle the password
    return password
      .split('')
      .sort(() => Math.random() - 0.5)
      .join('');
  }
}
