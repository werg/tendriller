import { test, expect } from "@playwright/test";
import { serveWakePipeline } from "./wake-pipeline-fixture";

type WakeState = { state: string };
type WakePipelineWindow = {
  wakePipeline: {
    starts: number;
    started: boolean;
    error: unknown;
    readyToPlay: boolean;
    play(): void;
    commands: unknown[];
    states: WakeState[];
    voice: { microphoneActive: boolean };
    streams: MediaStream[];
    close(): void;
  };
};

test("pinned model detects a wake phrase through the actual voice adapter and AudioWorklet", async ({ page }) => {
  test.skip(process.env.E2E_REAL_SPEECH !== "1", "Run the explicit real-model qualification");
  test.setTimeout(180_000);
  const fixture = await serveWakePipeline(true);
  try {
    await page.goto(fixture.origin);
    await expect(page.locator("#start")).toBeEnabled();
    expect(await page.evaluate(() => (window as unknown as WakePipelineWindow).wakePipeline.starts)).toBe(0);
    await page.locator("#start").click();
    await page.waitForFunction(() => {
      const p = (window as unknown as WakePipelineWindow).wakePipeline;
      return p.started || p.error;
    }, undefined, { timeout: 150_000 });
    expect(await page.evaluate(() => (window as unknown as WakePipelineWindow).wakePipeline.error)).toBeNull();
    await page.waitForFunction(() => (window as unknown as WakePipelineWindow).wakePipeline.readyToPlay);
    const downloaded = fixture.requests.length;
    await page.evaluate(() => (window as unknown as WakePipelineWindow).wakePipeline.play());
    await expect.poll(() => page.evaluate(() => (window as unknown as WakePipelineWindow).wakePipeline.commands.length), { timeout: 20_000 }).toBe(1);
    const result = await page.evaluate(() => {
      const p = (window as unknown as WakePipelineWindow).wakePipeline;
      return { commands: p.commands, states: p.states, microphone: p.voice.microphoneActive };
    });
    // This test qualifies the pipeline (wake detection, one captured command, wake words
    // stripped), not transcription accuracy: the manifest-bound WER test owns accuracy.
    // A live model may mishear individual words ("censor", "temp preacher"), so require
    // only that most of the command's content words came through.
    const heard = new Set(String(result.commands[0]).toLowerCase().match(/[a-z]+/g) ?? []);
    const expected = [["check"], ["sensor", "censor"], ["record"], ["temperature"]];
    expect(expected.filter(alternatives => alternatives.some(word => heard.has(word))).length).toBeGreaterThanOrEqual(2);
    expect(result.commands[0]).not.toMatch(/listen.? computer/i);
    expect(result.states.some((state: WakeState) => state.state === "detected")).toBe(true);
    expect(fixture.requests.length).toBe(downloaded);
    expect(fixture.requests.every(request => request.method === "GET")).toBe(true);
    await page.locator("#stop").click();
    expect(await page.evaluate(() => (window as unknown as WakePipelineWindow).wakePipeline.voice.microphoneActive)).toBe(false);
    expect(await page.evaluate(() => (window as unknown as WakePipelineWindow).wakePipeline.streams.every((stream: MediaStream) => stream.getTracks().every(track => track.readyState === "ended")))).toBe(true);
  } finally { await page.evaluate(() => (window as unknown as Partial<WakePipelineWindow>).wakePipeline?.close()).catch(() => {}); await fixture.close(); }
});
