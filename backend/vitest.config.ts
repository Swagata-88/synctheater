import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Run backend integration test files sequentially to avoid bcrypt/Socket.IO/FallbackStorage CPU & file contention
    fileParallelism: false,
  },
});
