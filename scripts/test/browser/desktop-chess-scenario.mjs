// DESKTOP_CHESS: two peers share one Chess window. White and Black are seats: a watcher and the
// other side's holder cannot move a side, and the Desktop's reducer refuses it too (turn-seats.mjs).
// An illegal move is refused in place; of two moves on one position (Bob's by hand, Ada's engine
// move) exactly one lands and the other is kept as a recovered copy; the other browser shows an engine move as signed
// and re-runs its search only when asked to verify it (the move and its analysis must match; the badge then reads
// "checked in your browser"), names who made each move from the signed history; a fork from an earlier move plays a second future, and the engine
// continues both. Wired into desktop-wm-e2e.test.mjs as checkChess(owner, visitor, {launch}).
import { expect } from '@playwright/test';

export async function checkChess(a, b, { launch }) {
  await a.evaluate(key => window.fixtureAdmit(key), await b.evaluate(() => window.fixtureKey));
  await b.waitForFunction(() => window.fixtureReader());
  const windows = page => page.locator('.wm-window.shared[data-app-name="chess"]');
  // The shared process id names the same window on both peers.
  let pid;
  const original = page => pid ? windows(page).and(page.locator(`[data-pid="${pid}"]`)) : windows(page).first();
  const forked = page => page.locator(`.wm-window.shared[data-app-name="chess"]:not([data-pid="${pid}"])`).first();
  const game = window => window.frameLocator('iframe[title="Chess"]:not([inert])').first();
  // The history bar is hidden until the window's ⋯ menu opens History; its counter counts all the same
  const seen = (window, text) => window.locator('.local-history output').filter({ hasText: text }).waitFor({ state: 'attached', timeout: 45_000 });
  const openHistory = async window => {
    await window.locator('.wm-titlebar [data-action="window-menu"]').click();
    await window.page().locator('.wm-menu [data-item="history"]').click();
    await window.locator('.local-history [data-step="back"]').waitFor();
  };
  const described = (window, text) => window.locator('.local-detail').filter({ hasText: text }).waitFor({ timeout: 45_000 });
  const last = window => game(window).locator('#moves .m.last');
  const move = async (window, from, to) => {
    // Click the origin square, then the target square, as a player would.
    await game(window).locator(`#board rect[data-square="${from}"]`).click();
    await game(window).locator(`#board rect[data-square="${to}"]`).click();
  };
  const engineMove = window => game(window).getByRole('button', { name: 'Engine move' }).click();
  const sit = (window, slot) => game(window).locator(`#seats [data-seat="${slot}"]`).click();
  const seatRow = (window, slot) => game(window).locator(`#seats .seat[data-slot="${slot}"]`);
  // Lazy by default: the other browser shows the signed move and re-runs the search on Verify.
  const verified = async window => {
    await expect(game(window).locator('#proof')).toHaveClass(/\bsigned\b/, { timeout: 60_000 });
    await game(window).getByRole('button', { name: 'Verify' }).click();
    await expect(game(window).locator('#proof')).toHaveClass(/\bok\b/, { timeout: 60_000 });
    await expect(game(window).locator('#proof .detail')).toContainText('Verified in this browser');
    // The Desktop's badge, from this browser's own re-run: same move, same depth, score and line
    await expect(game(window).locator('#proof')).toHaveAttribute('data-trust', 'checked');
    await expect(game(window).locator('#proof [data-trust=checked]')).toContainText('checked in your browser');
    await expect(game(window).locator('#verify-progress')).toContainText('Matches what');
  };
  const hold = () => b.evaluate(() => window.fixtureGuiHold());
  const queued = () => b.waitForFunction(() => window.fixtureGuiQueued);
  const release = () => b.evaluate(() => window.fixtureGuiRelease());

  // The demo position: Two Knights Defense after 4.Ng5, Black to move.
  await launch(a, '#open-chess');
  await windows(a).first().waitFor({ timeout: 60_000 });
  pid = await windows(a).first().getAttribute('data-pid');
  for (const page of [a, b]) {
    await original(page).locator('.wm-titlebar [data-action=fork]:enabled').waitFor({ timeout: 60_000 });
    await expect(game(original(page)).locator('#prompt strong')).toHaveText('Two Knights Defense');
    await expect(game(original(page)).locator('#status')).toHaveText('Black to move');
    await seen(original(page), '1 / 1');
  }

  // A watcher moves nothing: Black is free, and Bob has not sat down.
  await move(original(b), 'd7', 'd5');
  await expect(game(original(b)).locator('#status')).toContainText('Sit as Black to move its pieces.');
  await expect(game(original(b)).getByRole('button', { name: 'Engine move' })).toBeDisabled();
  await expect(original(b).locator('.local-history output')).toHaveText('1 / 1');
  // Ada sits as White and Bob as Black; each sees the other's seat taken
  await sit(original(a), 0);
  await expect(seatRow(original(a), 0)).toHaveAttribute('data-state', 'mine', { timeout: 30_000 });
  await expect(seatRow(original(b), 0)).toHaveAttribute('data-state', 'taken', { timeout: 30_000 });
  await expect(game(original(b)).locator('#seats [data-seat="0"]')).toHaveCount(0);
  await sit(original(b), 1);
  await expect(seatRow(original(b), 1)).toHaveAttribute('data-state', 'mine', { timeout: 30_000 });
  await expect(seatRow(original(a), 1)).toHaveAttribute('data-state', 'taken', { timeout: 30_000 });
  // White's holder cannot move Black's pieces
  await move(original(a), 'f8', 'c5');
  await expect(game(original(a)).locator('#status')).toContainText('plays Black.');
  await expect(original(a).locator('.local-history output')).toHaveText('1 / 1');

  // A move the rules refuse changes nothing and shares nothing.
  await move(original(b), 'd7', 'd4');
  await expect(game(original(b)).locator('#status')).toContainText('Illegal move');
  await expect(original(b).locator('.local-history output')).toHaveText('1 / 1');

  // Two moves on one position: Bob's 4…Bc5 is in flight while Ada's engine move for Black lands
  // (either seat may ask the engine; Stockfish plays 4…d5 here).
  await hold();
  await move(original(b), 'f8', 'c5');
  await queued();
  await engineMove(original(a));
  await seen(original(a), '2 / 2');
  await described(original(a), 'Engine: ');
  await release();
  await original(b).getByRole('button', { name: 'Open recovered copy' }).waitFor({ timeout: 30_000 });
  const blackReply = (await last(original(a)).innerText()).replace(/\s*SF.*$/su, '').trim();
  for (const page of [a, b]) {
    await seen(original(page), '2 / 2');
    await expect(last(original(page))).toContainText(blackReply);
  }
  // Bob's losing move is kept on his device as its own copy.
  await original(b).getByRole('button', { name: 'Open recovered copy' }).click();
  const recovered = b.locator('.wm-window.local').filter({ has: b.locator('iframe[title="Chess"]') }).first();
  await expect(game(recovered).locator('#moves .m.last')).toHaveText('Bc5', { timeout: 30_000 });

  // Ada asks Stockfish for White's move. Bob's browser shows it signed, and re-runs the search on Verify.
  await engineMove(original(a));
  await seen(original(a), '3 / 3');
  await described(original(a), 'Engine: ');
  await expect(game(original(a)).locator('#proof')).toHaveClass(/\bhere\b/);
  await expect(game(original(a)).locator('#proof')).toHaveAttribute('data-trust', 'ran-here');
  // The search's analysis is part of the signed move: a score for the side that moved, a depth and a line
  await expect(game(original(a)).locator('#proof .analysis')).toContainText(/for White · depth \d+\s*Best line: \S+/);
  await expect(game(original(a)).locator('#eval')).toBeVisible();
  const reply = (await last(original(a)).innerText()).replace(/\s*SF.*$/su, '').trim();
  await seen(original(b), '3 / 3');
  await expect(last(original(b))).toContainText(reply);
  // Bob sees who ran the engine and who moved, from the window's signed history, and the move as signed, not checked
  await expect(last(original(b))).toHaveAttribute('data-by', /\S/, { timeout: 30_000 });
  await expect(game(original(b)).locator('#seats .seat[data-slot="0"]')).toContainText('White: ');
  await expect(game(original(b)).locator('#proof')).toHaveAttribute('data-trust', 'signed');
  await expect(game(original(b)).locator('#proof .analysis')).toHaveText(await game(original(a)).locator('#proof .analysis').innerText());
  await verified(original(b));
  // The Desktop took Ada's signed checkpoint; its own check replays the recorded input on request.
  const engineLine = verdict => original(b).locator(`.action-journal .journal-line[data-verdict="${verdict}"]`).filter({ hasText: 'Engine: ' });
  await expect(engineLine('attested')).toHaveCount(1, { timeout: 60_000 });
  await openHistory(original(b));
  await original(b).locator('[data-step=history]').click();
  await original(b).locator('.action-journal .journal-verify').click();
  await expect(engineLine('matched')).toHaveCount(1, { timeout: 60_000 });

  // One position, two futures: Ada forks the opening position, where the seats start free; Bob
  // sits as Black and plays 4…Bc5 there, and the engine answers in both windows.
  await openHistory(original(a));
  await original(a).locator('[data-step="back"]').click();
  await original(a).locator('[data-step="back"]').click();
  await expect(original(a).locator('.wm-titlebar [data-action="fork"]')).toHaveText(/Fork step/);
  await original(a).locator('.wm-titlebar [data-action="fork"]').click();
  for (const page of [a, b]) await expect(windows(page)).toHaveCount(2, { timeout: 45_000 });
  await expect(game(forked(b)).locator('#status')).toHaveText('Black to move', { timeout: 45_000 });
  await expect(seatRow(forked(b), 1)).toHaveAttribute('data-state', 'free');
  await sit(forked(a), 0);
  await sit(forked(b), 1);
  await expect(seatRow(forked(b), 1)).toHaveAttribute('data-state', 'mine', { timeout: 30_000 });
  await move(forked(b), 'f8', 'c5');
  await seen(forked(a), '2 / 2');
  await engineMove(forked(a));
  await described(forked(a), 'Engine: ');
  await verified(forked(b));
  await engineMove(original(b));
  await described(original(b), 'Engine: ');
  await verified(original(a));
  for (const page of [a, b]) {
    await expect(game(forked(page)).locator('#moves')).toContainText('Bc5');
    await expect(game(original(page)).locator('#moves')).not.toContainText('Bc5');
    await expect(game(original(page)).locator('#moves')).toContainText(blackReply);
  }
}
