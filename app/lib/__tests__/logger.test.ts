import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  typeSafeLogger,
  logError,
  logInfo,
  logDebug,
  logWarn,
} from '../logger';

// The one logger instance the module under test creates at load; hoisted so the mock factory can return it
const { mockLogger } = vi.hoisted(() => ({
  mockLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    add: vi.fn(),
  },
}));

// Mock winston
vi.mock('winston', () => ({
  default: {
    createLogger: vi.fn(() => mockLogger),
    // format(transform) returns a factory; the other members are plain format builders
    format: Object.assign(
      vi.fn(() => vi.fn()),
      {
        combine: vi.fn(),
        timestamp: vi.fn(),
        errors: vi.fn(() => vi.fn()),
        json: vi.fn(),
        colorize: vi.fn(),
        simple: vi.fn(),
      }
    ),
    transports: {
      Console: vi.fn(),
    },
  },
}));

describe('Type-Safe Logger', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('typeSafeLogger.debug', () => {
    it('should log message only', () => {
      typeSafeLogger.debug('test message');
      expect(mockLogger.debug).toHaveBeenCalledWith('test message');
    });

    it('should log message with metadata', () => {
      const meta = { key: 'value' };
      typeSafeLogger.debug('test message', meta);
      expect(mockLogger.debug).toHaveBeenCalledWith('test message', meta);
    });
  });

  describe('typeSafeLogger.info', () => {
    it('should log message only', () => {
      typeSafeLogger.info('test message');
      expect(mockLogger.info).toHaveBeenCalledWith('test message');
    });

    it('should log message with metadata', () => {
      const meta = { key: 'value' };
      typeSafeLogger.info('test message', meta);
      expect(mockLogger.info).toHaveBeenCalledWith('test message', meta);
    });
  });

  describe('typeSafeLogger.warn', () => {
    it('should log message only', () => {
      typeSafeLogger.warn('test message');
      expect(mockLogger.warn).toHaveBeenCalledWith('test message');
    });

    it('should log message with metadata', () => {
      const meta = { key: 'value' };
      typeSafeLogger.warn('test message', meta);
      expect(mockLogger.warn).toHaveBeenCalledWith('test message', meta);
    });
  });

  describe('typeSafeLogger.error', () => {
    it('should log message only', () => {
      typeSafeLogger.error('test message');
      expect(mockLogger.error).toHaveBeenCalledWith('test message');
    });

    it('should log message with Error object', () => {
      const error = new Error('test error');
      typeSafeLogger.error('test message', error);
      expect(mockLogger.error).toHaveBeenCalledWith('test message', {
        error: 'test error',
        stack: error.stack,
        name: 'Error',
      });
    });

    it('should log message with metadata', () => {
      const meta = { key: 'value' };
      typeSafeLogger.error('test message', meta);
      expect(mockLogger.error).toHaveBeenCalledWith('test message', meta);
    });

    it('should log message with metadata and Error', () => {
      const meta = { context: 'test' };
      const error = new Error('test error');
      typeSafeLogger.error('test message', meta, error);
      expect(mockLogger.error).toHaveBeenCalledWith('test message', {
        context: 'test',
        error: 'test error',
        stack: error.stack,
        name: 'Error',
      });
    });

    it('should handle non-Error objects', () => {
      const nonError = { message: 'not an error' };
      typeSafeLogger.error('test message', nonError);
      expect(mockLogger.error).toHaveBeenCalledWith('test message', nonError);
    });

    it('should handle primitive values', () => {
      typeSafeLogger.error('test message', 'string error');
      expect(mockLogger.error).toHaveBeenCalledWith('test message', {
        error: 'string error',
      });
    });
  });

  describe('Utility functions', () => {
    it('logError should work with Error object', () => {
      const error = new Error('test error');
      logError('test message', error);
      expect(mockLogger.error).toHaveBeenCalledWith('test message', {
        error: 'test error',
        stack: error.stack,
        name: 'Error',
      });
    });

    it('logInfo should work with metadata', () => {
      const meta = { key: 'value' };
      logInfo('test message', meta);
      expect(mockLogger.info).toHaveBeenCalledWith('test message', meta);
    });

    it('logDebug should work with metadata', () => {
      const meta = { key: 'value' };
      logDebug('test message', meta);
      expect(mockLogger.debug).toHaveBeenCalledWith('test message', meta);
    });

    it('logWarn should work with metadata', () => {
      const meta = { key: 'value' };
      logWarn('test message', meta);
      expect(mockLogger.warn).toHaveBeenCalledWith('test message', meta);
    });
  });

  describe('Edge cases', () => {
    it('should handle null/undefined metadata gracefully', () => {
      typeSafeLogger.debug('test message', undefined);
      expect(mockLogger.debug).toHaveBeenCalledWith('test message');
    });

    it('should handle empty string error', () => {
      typeSafeLogger.error('test message', '');
      expect(mockLogger.error).toHaveBeenCalledWith('test message', {
        error: '',
      });
    });

    it('should handle zero as error value', () => {
      typeSafeLogger.error('test message', 0);
      expect(mockLogger.error).toHaveBeenCalledWith('test message', {
        error: '0',
      });
    });
  });
});
