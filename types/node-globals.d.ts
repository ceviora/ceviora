/**
 * Node.js Global Type Definitions - Emergency TypeScript Remediation
 * Ensures Node.js globals are properly typed
 */

declare global {
  // Node.js process environment
  namespace NodeJS {
    interface ProcessEnv {
      [key: string]: string | undefined;
      NODE_ENV?: 'development' | 'production' | 'test';
      DATABASE_URL?: string;
      JWT_SECRET?: string;
      NEXT_PUBLIC_APP_URL?: string;
      REDIS_URL?: string;
      PORT?: string;
      BASE_PORT_OFFSET?: string;
    }

    interface Global {
      logger?: Logger;
      io?: any;
    }

    // Hot Module Replacement (HMR) interface
    interface Module {
      hot?: {
        accept(path?: string | string[], callback?: () => void): void;
        dispose(callback: () => void): void;
        invalidate(): void;
      };
    }
  }

  // Buffer global (Node.js)
  var Buffer: typeof import('buffer').Buffer;

  // Global fetch for Node.js environments
  var fetch: typeof import('undici').fetch;

  // Module global for HMR
  var module: NodeJS.Module;
}

export {};
