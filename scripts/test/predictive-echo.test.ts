// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import { createPredictiveEcho, PREDICT_STYLE_OFF, PREDICT_STYLE_ON } from '../../docs/tutorial/shared/helpers/predictive-echo.ts';

test('predictive echo predicts cooked TTY printable input & backspace and reconciles without resets', () => {
  const echo = createPredictiveEcho();
  const cooked = { echo: true, raw: false };
  const base = '>>> ';

  // Backspace at empty line does not predict
  assert.equal(echo.predictLine('\x7f', { tty: cooked }), null);

  // Printable chars + backspace predict synchronously
  assert.deepEqual(echo.predictLine('4+4', { tty: cooked }), { rawBytes: '4+4', displayBytes: '4+4' });
  assert.deepEqual(echo.predictLine('\x7f', { tty: cooked }), { rawBytes: '\b \b', displayBytes: '\b \b' });
  assert.deepEqual(echo.predictLine('2', { tty: cooked }), { rawBytes: '2', displayBytes: '2' });
  assert.equal(echo.lineEcho, '4+4\b \b2');
  assert.equal(echo.hasUnreconciledEcho, true);

  // Enter marks line boundary and suppresses typeahead until guest confirms
  echo.markLineBoundary();
  assert.equal(echo.predictLine('typeahead', { tty: cooked }), null);

  // Exact guest stream confirms with zero replay
  const rec = echo.reconcileStream(base, base + '4+4\b \b2\r\n6\r\n>>> ');
  assert.equal(rec.extendsStream, true);
  assert.equal(rec.matched, '4+4\b \b2'.length);
  assert.equal(rec.replay, false);
  assert.equal(rec.confirmed, true);
  assert.equal(echo.hasUnreconciledEcho, false);
});

test('predictive echo suppresses non-echo passwords, raw/alt-screen, and applies adaptive mismatch backoff', () => {
  const echo = createPredictiveEcho({ maxMismatches: 2 });
  const cooked = { echo: true, raw: false };

  // Non-echo (password prompt), raw mode, and alternate screen are always suppressed
  assert.equal(echo.predictLine('secret', { tty: { echo: false, raw: false } }), null);
  assert.equal(echo.predictLine('q', { tty: { echo: true, raw: true } }), null);
  assert.equal(echo.predictLine('abc', { tty: cooked, isAlternate: true }), null);

  // Two consecutive mismatches trigger adaptive backoff
  assert.ok(echo.predictLine('123', { tty: cooked }));
  const m1 = echo.reconcileStream('$ ', '$ ***');
  assert.equal(m1.replay, true);
  assert.equal(m1.confirmed, false);
  assert.equal(echo.suppressed, false);

  assert.ok(echo.predictLine('456', { tty: cooked }));
  const m2 = echo.reconcileStream('$ ***', '$ ******');
  assert.equal(m2.replay, true);
  assert.equal(m2.confirmed, false);
  assert.equal(echo.suppressed, true);

  // While suppressed, further typing produces no local prediction
  assert.equal(echo.predictLine('789', { tty: cooked }), null);

  // Guest newline lifts backoff automatically for the next prompt
  echo.reconcileStream('$ ******', '$ ******\r\n$ ');
  assert.equal(echo.suppressed, false);
  assert.ok(echo.predictLine('ls', { tty: cooked }));
});

test('styled Mosh prediction wraps speculative text in dim+underline and requests crisp repaint on confirm', () => {
  const echo = createPredictiveEcho({ styled: true });
  const cooked = { echo: true, raw: false };
  const p = echo.predictLine('hi', { tty: cooked });
  assert.ok(p);
  assert.equal(p.rawBytes, 'hi');
  assert.equal(p.displayBytes, `${PREDICT_STYLE_ON}hi${PREDICT_STYLE_OFF}`);

  // When guest confirms 'hi', replay is true so the faint/underlined text repaints crisply
  const rec = echo.reconcileStream('$ ', '$ hi');
  assert.equal(rec.confirmed, true);
  assert.equal(rec.replay, true);
  assert.equal(rec.matched, 0);
});

test('grid TUI prediction protects status rows and respects minCol/cols boundaries', () => {
  const echo = createPredictiveEcho();
  // Bottom 2 status rows are protected
  assert.equal(echo.predictGrid('a', { cx: 4, cy: 22, cols: 80, rows: 24, predictMinCol: 0 }), null);
  // Printable insert emits ICH
  assert.deepEqual(echo.predictGrid('ab', { cx: 4, cy: 5, cols: 80, rows: 24, predictMinCol: 2 }), { displayBytes: '\x1b[2@ab' });
  // Backspace respects predictMinCol
  assert.equal(echo.predictGrid('\x7f', { cx: 2, cy: 5, cols: 80, rows: 24, predictMinCol: 2 }), null);
  assert.deepEqual(echo.predictGrid('\x7f', { cx: 3, cy: 5, cols: 80, rows: 24, predictMinCol: 2 }), { displayBytes: '\b\x1b[P' });
  // Right edge prevents overflow
  assert.equal(echo.predictGrid('xyz', { cx: 78, cy: 5, cols: 80, rows: 24, predictMinCol: 0 }), null);
});

test('line prediction handles batched edits atomically and leaves nonblocking jobs to the guest', () => {
  const echo = createPredictiveEcho();
  const tty = { echo: true };
  assert.equal(echo.predictLine('hidden', { tty: { ...tty, blockingStdin: false } }), null);
  assert.equal(echo.predictLine('foo\x7f\x7f\x7f\x7f', { tty }), null);
  assert.equal(echo.lineEcho, '');
  assert.equal(echo.predictLine('4+3\x7f2', { tty })?.displayBytes, '4+3\b \b2');
  assert.equal(echo.predictLine('\x7f\x7f\x7f', { tty })?.rawBytes, '\b \b'.repeat(3));
  assert.equal(echo.predictLine('\x7f', { tty }), null);
});

test('grid redraws never count as incorrect cooked-line predictions', () => {
  const echo = createPredictiveEcho();
  for (let i = 0; i < 5; i++) {
    assert.ok(echo.predictGrid('x'));
    const result = echo.reconcileStream('old', 'new');
    assert.equal(result.replay, true);
    assert.equal(result.suppressed, false);
  }
});
