/**
 * Prints a startup notice, except inside `node --test`.
 *
 * The test runner reads each test process's stdout as binary messages mixed
 * with plain text. Text right after a message can be misread as the next
 * message's length, and an emoji there makes the runner fail with "Unable to
 * deserialize cloned data" even though every test passed.
 */
export function logStartup(message: string): void {
  if (process.env.NODE_TEST_CONTEXT) return;
  console.log(message);
}
