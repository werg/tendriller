export const terminalHelp = `Chronolog OS · shared Desktop

  tendril up demo --port 8798           Start or reuse a local project (development checkout)
  tendril bench demo --peers 16         Run real shared workloads in this local project
  tendril down demo                     Stop that host and keep its data
  tendril context add work --project demo
  tendril context use work              Choose a named Desktop for future commands
  tendril context list                  Show targets without URL access paths
  tendril cp notes.txt :/mnt/shared/notes.txt    Copy one file, use --force to replace
  tendril inspect [PID]                 Inspect the workspace or a job
  tendril logs -f PID                   Follow a job's retained screen or output
  tendril exec --timings --wait observed -- pwd  Check a second public reader
  tendril inspect --operation ID        Check a workspace receipt without repeating it
  tendril retry ID                      Retry the original signed workspace operation
  tendril shell                         Open a shared window in /mnt/shared
  tendril shell --timings --wait observed  Reuse one reader to check shell lines
  tendril shell --close WINDOW          Close an idle shared terminal
  tendril shell --keep                  Leave the window open on exit
  tendril ps [--all] [--json]           List windows and processes, including finished jobs with --all
  tendril shell --attach WINDOW         Rejoin an existing terminal
  tendril exec -it nano notes.txt       Start a foreground job with a real TTY
  tendril exec -- ls -la                Run exact arguments and return the guest exit code
  tendril exec --command 'pwd | head'   Interpret a shell line on the guest
  tendril exec --stdin -- cat           Forward piped input
  tendril exec --network any -- npm install       Let a program use the internet from here
  tendril os network npm pypi           Sites every program of the page may use (any: all of them)
  tendril exec --json -- pwd            Include the operation ID and result

Use --context NAME or --project NAME to override the selected Desktop.
Use --history off to disable local history and pending editor recovery files.
A leading space skips a line. At [pending], type ahead while the editor exits.
Commands wait for local confirmation. Check inspect --operation ID on failure.
Use --workspace DIR and --page SLUG, or --url HTTPS_PAGE for a public guest.
The current workspace and its only page are the defaults. Use --cwd /mnt/path
to start elsewhere. Pass --operation ID to exec for a repeatable operation ID.
Piped shell input runs one command per line. Type exit or Ctrl+D to leave.
Ctrl+] detaches a foreground job. Use ps and shell --attach to return.
Commands and input are shared with the page. Never enter private credentials.`;
