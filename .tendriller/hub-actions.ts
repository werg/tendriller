// This repository's own handling of host actions for `tendril hub runner`. An action without a handler here is handled
// by the runner: `spawn_session` and `start_review` start the coding harness in the checkout the person chose, which
// the runner has looked up (a branch needs a checkout on the runner), and `scan_worktrees` rescans.
// Every action except `scan_worktrees` is enforced human-only by the `project-hub` reducer.

interface ReviewPayload {
  branch?: string;
  prompt?: string;
  target?: string;
}

interface LaunchContext {
  /** Starts the harness of the action in its checkout; `prompt` replaces the action's own. */
  launchHarness(options?: { prompt?: string }): Promise<unknown>;
}

export const actions = {
  start_review: (payload: ReviewPayload, { launchHarness }: LaunchContext): Promise<unknown> => launchHarness({
    prompt: payload.prompt ?? `Review ${payload.branch || payload.target || 'current changes'} and post findings to the Project Hub channel.`,
  }),
};
