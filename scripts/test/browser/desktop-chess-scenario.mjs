// DESKTOP_CHESS: two peers share one Chess window. Bob sees it as a card until he presses Open App. Each
// writer plays a side the moment the board opens (the Desktop seats it on a free one); a player sees Stop
// playing and no Play button, a watcher sees Play for a free side. A watcher and the other side's player
// cannot move a side, and the Desktop's reducer refuses it too (turn-seats.mjs).
// An illegal move is refused in place; of two moves on one position (Bob's by hand, Ada's engine
// move) exactly one lands and the other is kept as a recovered copy; the other browser shows an engine move as signed
// and re-runs its search only when asked to verify it (the move and its analysis must match; the badge then reads
// "checked in your browser"), names who made each move from the signed history; a fork from an earlier move plays a second future, and the engine
// continues both. Wired into desktop-wm-e2e.test.mjs as checkChess(owner, visitor, {launch}).
import { expect } from '@playwright/test';
import { expectSameRenderedText, showWindow } from './desktop-windows.mjs';

export async function checkChess(a, b, { launch }) {
  await a.evaluate(key => window.fixtureAdmit(key), await b.evaluate(() => window.fixtureKey));
  await b.waitForFunction(() => window.fixtureReader());
  const windows = page => page.locator('.wm-window.shared[data-app-name="chess"]');
  // An app window has no process id: its own id names the same window on both peers (as in the notebook scenario)
  let winId;
  const original = page => windows(page).and(page.locator(`[data-win-id="${winId}"]`));
  const forked = page => page.locator(`.wm-window.shared[data-app-name="chess"]:not([data-win-id="${winId}"])`).first();
  // Chess is a 2.6 MB bundle, so whoever is not part of a window sees its card, with Open App and no
  // Fork, until they press Open App (observed-window.mjs); the app then loads and, for a writer, takes
  // a free side. The window's opener has the app at once, with its Fork.
  const ensureOpen = async window => {
    const openBtn = window.locator('[data-action="open-observed"]:visible');
    const forkBtn = window.locator('.wm-titlebar [data-action=fork]:not([hidden]):enabled');
    await openBtn.or(forkBtn).first().waitFor({ timeout: 60_000 });
    if (await openBtn.isVisible().catch(() => false)) await openBtn.click();
    await forkBtn.waitFor({ timeout: 60_000 });
  };
  const game = window => window.frameLocator('iframe[title="Chess"]:not([inert])').first();
  // The history bar is hidden until the window's ⋯ menu opens History; its counter counts all the same
  const seen = (window, text) => window.locator('.local-history output').filter({ hasText: text }).waitFor({ state: 'attached', timeout: 45_000 });
  const openHistory = async window => {
    await window.locator('.wm-titlebar [data-action="window-menu"]').click();
    await window.page().locator('.wm-menu [data-item="history"]').click();
    await window.locator('.local-history [data-step="back"]').waitFor();
  };
  // The latest step's summary, as the history slider announces it ('Engine: d5 · 2 of 2'); the
  // detail line under the bar only speaks for an earlier point or work in flight
  const described = (window, text) => expect(window.locator('.local-history input[type=range]')).toHaveAttribute('aria-valuetext', new RegExp('^' + text), { timeout: 45_000 });
  const last = window => game(window).locator('#moves .m.last');
  const move = async (window, from, to) => {
    // Click the origin square, then the target square, as a player would.
    await game(window).locator(`#board rect[data-square="${from}"]`).click();
    await game(window).locator(`#board rect[data-square="${to}"]`).click();
  };
  const engineMove = window => game(window).getByRole('button', { name: 'Engine move' }).click();
  // Test hooks: a side's row says free, mine, taken (someone else plays it) or idle (its player is away)
  const seatRow = (window, slot) => game(window).locator(`#seats .seat[data-slot="${slot}"]`);
  const playingNow = window => game(window).locator('#seats .seat[data-state="mine"]');
  const sideButton = (window, name) => game(window).getByRole('button', { name, exact: true });
  const stopPlaying = async window => {
    await sideButton(window, 'Stop playing').click();
    await expect(playingNow(window)).toHaveCount(0, { timeout: 30_000 });
  };
  const play = async (window, slot) => {
    await sideButton(window, slot ? 'Play Black' : 'Play White').click();
    await expect(seatRow(window, slot)).toHaveAttribute('data-state', 'mine', { timeout: 30_000 });
  };
  // Opening the board seats each writer on a free side, in the log's order. Wait for that (it is the
  // behaviour under test), then leave Ada on White and Bob on Black, stepping off and choosing if the
  // log's order gave them the other way round.
  const takeSides = async (ada, bob) => {
    for (const window of [ada, bob]) await expect(playingNow(window)).toHaveCount(1, { timeout: 45_000 });
    if (await seatRow(ada, 0).getAttribute('data-state') !== 'mine') {
      await stopPlaying(ada);
      await stopPlaying(bob);
      await play(ada, 0);
      await play(bob, 1);
    }
    await expect(seatRow(ada, 0)).toHaveAttribute('data-state', 'mine', { timeout: 30_000 });
    await expect(seatRow(bob, 1)).toHaveAttribute('data-state', 'mine', { timeout: 30_000 });
    await expect(seatRow(ada, 1)).toHaveAttribute('data-state', 'taken', { timeout: 30_000 });
    await expect(seatRow(bob, 0)).toHaveAttribute('data-state', 'taken', { timeout: 30_000 });
    // A player has one Stop playing and no Play or Take over (the other side is not theirs to take)
    for (const window of [ada, bob]) {
      await expect(sideButton(window, 'Stop playing')).toHaveCount(1);
      await expect(game(window).getByRole('button', { name: /^(Play|Take over) / })).toHaveCount(0);
    }
  };
  // Lazy by default: a window shows the other browser's engine move signed and re-runs the search on
  // Verify. A window its person is playing in (shown and focused) is one they act on, and there the
  // Desktop runs others' steps itself (demand.mjs `interacting`): the chess app re-runs the search and
  // must find the same move and analysis (performCommand), so the move reads checked as it arrives,
  // with nothing left to press. `acting` says which window this is.
  const verified = async (window, { acting = false } = {}) => {
    const proof = game(window).locator('#proof');
    if (!acting) {
      await expect(proof).toHaveClass(/\bsigned\b/, { timeout: 60_000 });
      await game(window).getByRole('button', { name: 'Verify' }).click();
    }
    await expect(proof).toHaveClass(/\bok\b/, { timeout: 60_000 });
    await expect(proof.locator('.detail')).toContainText('Verified in this browser');
    // The Desktop's badge, from this browser's own re-run: same move, same depth, score and line
    await expect(proof).toHaveAttribute('data-trust', 'checked');
    await expect(game(window).locator('#proof [data-trust=checked]')).toContainText('checked in your browser');
    if (!acting) await expect(game(window).locator('#verify-progress')).toContainText('Matches what');
  };
  const hold = () => b.evaluate(() => window.fixtureGuiHold());
  const queued = () => b.waitForFunction(() => window.fixtureGuiQueued);
  const release = () => b.evaluate(() => window.fixtureGuiRelease());

  // The demo position: Two Knights Defense after 4.Ng5, Black to move.
  await launch(a, '#open-chess');
  await windows(a).first().waitFor({ timeout: 60_000 });
  winId = await windows(a).first().getAttribute('data-win-id');
  expect(winId).toBeTruthy();
  // Bob sees the game as a card first: who plays, never places
  const card = original(b).locator('.observed-card');
  await expect(card.locator('.observed-facts')).toContainText(/ is playing · room for 1 more/u, { timeout: 60_000 });
  await expect(card).not.toContainText(/\bseats?\b/iu);
  for (const page of [a, b]) {
    await ensureOpen(original(page));
    await expect(game(original(page)).locator('#prompt strong')).toHaveText('Two Knights Defense');
    await expect(game(original(page)).locator('#status')).toHaveText('Black to move');
    await seen(original(page), '1 / 1');
  }

  // Each browser already plays a side; Ada has White and Bob has Black
  await takeSides(original(a), original(b));
  // A watcher moves nothing: Bob stops playing, so Black is free and he is no longer its player
  await stopPlaying(original(b));
  await expect(seatRow(original(b), 1)).toHaveAttribute('data-state', 'free', { timeout: 30_000 });
  await move(original(b), 'd7', 'd5');
  await expect(game(original(b)).locator('#status')).toContainText('Play Black to move its pieces.');
  await expect(game(original(b)).getByRole('button', { name: 'Engine move' })).toBeDisabled();
  await expect(original(b).locator('.local-history output')).toHaveText('1 / 1');
  // Bob plays Black again; Ada sees that side taken
  await play(original(b), 1);
  await expect(seatRow(original(a), 1)).toHaveAttribute('data-state', 'taken', { timeout: 30_000 });
  await expect(game(original(b)).getByRole('button', { name: /^(Play|Take over) / })).toHaveCount(0);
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
    await expect(last(original(page))).toContainText(blackReply, { useInnerText: true });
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
  // The recovered copy opened maximized, so Bob's shared board is off stage. A hidden shared window
  // does not restore new checkpoints into its app (the lazy Desktop runs only what a device shows;
  // shared-gui.mjs sync); the log already holds Ada's step, and the board catches up once shown.
  // Bob goes back to the shared game
  await showWindow(b, winId, 'Chess');
  await seen(original(b), '3 / 3');
  await expect(last(original(b))).toContainText(reply, { useInnerText: true });
  // Bob sees who ran the engine and who moved, from the window's signed history, and the move as signed, not checked
  await expect(last(original(b))).toHaveAttribute('data-by', /\S/, { timeout: 30_000 });
  await expect(game(original(b)).locator('#seats .seat[data-slot="0"]')).toContainText('White: ');
  await expect(game(original(b)).locator('#proof')).toHaveAttribute('data-trust', 'signed');
  // The same analysis as rendered (innerText on both sides: the line break is layout, not text)
  await expectSameRenderedText(game(original(a)).locator('#proof .analysis'), game(original(b)).locator('#proof .analysis'));
  await verified(original(b));
  // The Desktop took Ada's signed checkpoint; its own check replays the recorded input on request.
  const engineLine = verdict => original(b).locator(`.action-journal .journal-line[data-verdict="${verdict}"]`).filter({ hasText: 'Engine: ' });
  await expect(engineLine('attested')).toHaveCount(1, { timeout: 60_000 });
  await openHistory(original(b));
  await original(b).locator('[data-step=history]').click();
  await original(b).locator('.action-journal .journal-verify').click();
  await expect(engineLine('matched')).toHaveCount(1, { timeout: 60_000 });

  // One position, two futures: Ada forks the opening position, where both sides start free (each of
  // them then plays one as the board opens); Bob plays Black and 4…Bc5 there, and the engine answers
  // in both windows.
  await openHistory(original(a));
  await original(a).locator('[data-step="back"]').click();
  await original(a).locator('[data-step="back"]').click();
  await expect(original(a).locator('.wm-titlebar [data-action="fork"]')).toHaveText(/Fork step/);
  await original(a).locator('.wm-titlebar [data-action="fork"]').click();
  // Ada's own fork takes her stage. For Bob it is someone else's new window: a free stage place, or
  // his taskbar with a notice while he plays (stage-arrivals.mjs); he looks at it from there
  await expect(windows(a)).toHaveCount(2, { timeout: 45_000 });
  await showWindow(b, await forked(a).getAttribute('data-win-id'), 'Chess');
  for (const page of [a, b]) await ensureOpen(forked(page));
  await expect(game(forked(b)).locator('#status')).toHaveText('Black to move', { timeout: 45_000 });
  await takeSides(forked(a), forked(b));
  await move(forked(b), 'f8', 'c5');
  await seen(forked(a), '2 / 2');
  await engineMove(forked(a));
  await described(forked(a), 'Engine: ');
  // Bob plays in this fork, so his browser runs Ada's engine step itself and shows it checked at once
  await verified(forked(b), { acting: true });
  // The fork took the stage, so the shared game may have left it: Bob goes back before he asks its engine
  await showWindow(b, winId, 'Chess');
  await engineMove(original(b));
  await described(original(b), 'Engine: ');
  await verified(original(a));
  for (const page of [a, b]) {
    await expect(game(forked(page)).locator('#moves')).toContainText('Bc5');
    await expect(game(original(page)).locator('#moves')).not.toContainText('Bc5');
    await expect(game(original(page)).locator('#moves')).toContainText(blackReply);
  }
}
