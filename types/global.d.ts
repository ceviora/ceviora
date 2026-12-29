/**
 * Global type definitions for Ceviora
 * TypeScript Emergency Remediation - P0 Type Safety
 * exactOptionalPropertyTypes compatibility fixes
 */

import { Server as SocketIOServer } from 'socket.io';

declare global {
  // JWT Decoded token type with enhanced compatibility
  interface DecodedJWT {
    sub: string;
    id?: string; // Make optional for better compatibility
    userId?: string; // Alternative field name
    email: string;
    iat: number;
    exp: number;
    role?: string;
    [key: string]: any;
  }

  // Global io instance
  namespace globalThis {
    var io: SocketIOServer | undefined;
  }

  // exactOptionalPropertyTypes compatibility utility types
  type OptionalExact<T> = T | undefined;

  // Common Prisma-compatible types for exactOptionalPropertyTypes
  type PrismaOptional<T> = T | null | undefined;

  // Safe optional type that works with exactOptionalPropertyTypes
  type SafeOptional<T> = T extends infer U ? U | undefined : never;

  // Utility type for handling optional properties in exactOptionalPropertyTypes
  type ExactOptional<T, K extends keyof T> = Omit<T, K> & {
    [P in K]?: T[P] | undefined;
  };

  // Enhanced utility types for Phase 2C
  type NonEmptyString<T extends string> = T extends '' ? never : T;
  type Flatten<T> = T extends (infer U)[] ? U : T;
  type StringOrNumber = string | number;
  type MaybeArray<T> = T | T[];
  type MaybePromise<T> = T | Promise<T>;

  // Type-safe request/response patterns
  type RequestHandler<T = any> = (req: any, res: any) => MaybePromise<T>;
  type ApiRoute<T = any> = (request: Request) => MaybePromise<Response>;

  // Error boundary types
  type ErrorBoundaryInfo = {
    componentStack: string;
  };

  // Enhanced function types for overload resolution
  type OverloadedFunction<T extends AnyFunction[]> = T[number];
  type InferArgs<T extends AnyFunction> = T extends (...args: infer A) => any
    ? A
    : never;
  type InferReturn<T extends AnyFunction> = T extends (
    ...args: any[]
  ) => infer R
    ? R
    : never;

  // Type guard utilities for null safety with implementations
  function isNonNull<T>(value: T | null | undefined): value is NonNullable<T> {
    return value !== null && value !== undefined;
  }

  function isDefined<T>(value: T | undefined): value is T {
    return value !== undefined;
  }

  function assertExists<T>(
    value: T | null | undefined,
    message?: string
  ): asserts value is NonNullable<T> {
    if (value === null || value === undefined) {
      throw new Error(message || 'Value is null or undefined');
    }
  }

  // Safe type casting
  function safeCast<T>(value: unknown, defaultValue: T): T {
    return (value as T) ?? defaultValue;
  }

  // Enhanced error handling types
  type ErrorLike = Error | { message: string; stack?: string; name?: string };

  // Function overload utility types
  type Overload<T extends (...args: any[]) => any> = T;
  type AnyFunction = (...args: any[]) => any;
  type AsyncFunction<T = any> = (...args: any[]) => Promise<T>;
}

export {};
