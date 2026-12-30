import { expect } from 'bun:test';

// Bun 1.3.11's promise matchers synchronously re-enter the event loop in
// waitForPromise and can crash while sockets close. Await before asserting.
export async function expectRejected(promise, expected) {
  try {
    await promise;
  } catch (error) {
    if (arguments.length > 1) expect(error).toMatchObject(expected);
    return error;
  }
  throw new Error('Expected promise to reject, but it resolved');
}

export async function expectRejectedToThrow(promise, ...expected) {
  const error = await expectRejected(promise);
  expect(() => { throw error; }).toThrow(...expected);
}
