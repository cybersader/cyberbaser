import { test } from 'node:test';
import { ringCases } from './ring-conformance.js';

for (const [name, run] of ringCases) test(name, run);
