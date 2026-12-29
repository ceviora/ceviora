import { beforeAll, afterAll } from 'vitest';

beforeAll(async () => {
  // Set test environment variables
  process.env.NODE_ENV = 'test';
  process.env.ISSUE6_TYPE_SYSTEM_ENABLED = 'true';
  process.env.USE_REGISTRATION_API_V2 = 'true';
  process.env.MIN_TYPE_INFERENCE_CONFIDENCE = '0.5';
  process.env.MIN_REGISTRATION_QUALITY_SCORE = '0.3';
  process.env.ISSUE6_DEBUG_LOGGING = 'true';

  console.log('🔧 Integration test environment configured');
});

afterAll(async () => {
  console.log('🧹 Integration test cleanup completed');
});