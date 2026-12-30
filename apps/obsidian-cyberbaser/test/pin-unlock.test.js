import { test } from 'bun:test';
import { pinCases } from './harness/pin-conformance.js';

for (const [name, check] of pinCases) test(`local unlock: ${name}`, check);
