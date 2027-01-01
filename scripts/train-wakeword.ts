#!/usr/bin/env node
// Train or inspect a custom LiveKit WakeWord 2 streaming ONNX model for Tendriller.
//
// Usage:
//   # Train a custom phrase locally (requires uv, CUDA GPU or Apple Silicon, and LiveKit Cloud creds):
//   node scripts/train-wakeword.ts --phrase "Hey Tendril" --pronounce "tendril=T EH1 N D R AH0 L" --hard-negative "hey central"
//
//   # Preview the exact commands (or get the Colab link if you have no local GPU):
//   node scripts/train-wakeword.ts --phrase "Hey Tendril" --dry-run
//
//   # Inspect & hash an already-trained LiveKit WakeWord 2 .onnx file and print ready-to-paste snippets:
//   node scripts/train-wakeword.ts --inspect ./hey_tendril.onnx --phrase "Hey Tendril"
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';

const COLAB_URL = 'https://colab.research.google.com/github/livekit/livekit-wakeword/blob/main/notebooks/train_wake_word.ipynb';

function slugifyPhrase(phrase: string): string {
  return phrase
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'custom_wakeword';
}

function titleCase(phrase: string): string {
  return phrase
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/\b\w/g, ch => ch.toUpperCase());
}

/** Light structural sanity check that a binary .onnx file is a LiveKit WakeWord 2 streaming model. */
function checkStreamingV2Onnx(bytes: Buffer): { looksV2: boolean; hasChunk: boolean; hasScore: boolean } {
  const hasChunk = bytes.includes(Buffer.from('chunk', 'utf8'));
  const hasScore = bytes.includes(Buffer.from('score', 'utf8'));
  return { looksV2: hasChunk && hasScore, hasChunk, hasScore };
}

async function inspectModel(filePath: string, opts: { id?: string; phrase?: string; label?: string; threshold?: number; debounceSec?: number }): Promise<void> {
  const abs = resolve(filePath);
  if (!existsSync(abs)) throw new Error(`Model file not found: ${abs}`);
  const bytes = await readFile(abs);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const etag = createHash('md5').update(bytes).digest('hex');
  const check = checkStreamingV2Onnx(bytes);
  const name = basename(abs);
  const defaultId = slugifyPhrase(name.replace(/\.onnx$/i, ''));
  const id = opts.id || defaultId;
  const phrase = opts.phrase || titleCase(id.replace(/_/g, ' '));
  const label = opts.label || phrase;
  const threshold = opts.threshold ?? 0.5;
  const debounceSec = opts.debounceSec ?? 2.0;

  console.log(`\nInspected LiveKit WakeWord 2 model: ${abs}`);
  console.log(`  size:   ${bytes.length.toLocaleString('en-US')} bytes (${(bytes.length / 1e6).toFixed(2)} MB)`);
  console.log(`  sha256: ${sha256}`);
  console.log(`  etag:   ${etag}`);
  console.log(`  v2 check: ${check.looksV2 ? 'PASS (contains streaming "chunk" & "score" tensors)' : `WARNING (hasChunk=${check.hasChunk}, hasScore=${check.hasScore}; ensure this was trained with livekit-wakeword v2)`}`);

  const pageConfig = {
    id,
    label,
    phrase,
    url: `./assets/${name}`,
    sha256,
    size: bytes.length,
    threshold,
    debounceSec,
  };

  console.log('\n── 1. Page runtime snippet (window.tendril.chat.configure / createVoice) ──');
  console.log(JSON.stringify({
    voice: {
      wake: {
        defaultModel: id,
        customModels: [pageConfig],
      },
    },
  }, null, 2));

  console.log('\n── 2. Built-in runtime/resources.ts catalog entry ──');
  console.log(JSON.stringify({
    id,
    label,
    phrase,
    name,
    type: 'application/octet-stream',
    size: bytes.length,
    etag,
    sha256,
    url: `_tendril/assets/${sha256}/${name}`,
    threshold,
    debounceSec,
  }, null, 2));
}

function runCommand(cmd: string, args: string[], cwd: string, dryRun: boolean): void {
  const rendered = [cmd, ...args.map(a => (/\s/.test(a) ? JSON.stringify(a) : a))].join(' ');
  console.log(`\n$ ${rendered}`);
  if (dryRun) return;
  const result = spawnSync(cmd, args, { cwd, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Command exited with status ${result.status}`);
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      phrase: { type: 'string', short: 'w' },
      id: { type: 'string' },
      label: { type: 'string' },
      language: { type: 'string', short: 'l', default: 'en' },
      pronounce: { type: 'string', multiple: true },
      say: { type: 'string' },
      'hard-negative': { type: 'string', multiple: true },
      steps: { type: 'string', default: '5000' },
      clips: { type: 'string' },
      out: { type: 'string', short: 'o', default: '.build/wakeword-models' },
      threshold: { type: 'string' },
      debounce: { type: 'string' },
      preview: { type: 'boolean', default: false },
      yes: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      inspect: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help || (!values.inspect && !values.phrase)) {
    console.log(`Train or inspect a custom LiveKit WakeWord 2 (.onnx) model for Tendriller.

Usage:
  node scripts/train-wakeword.ts --phrase "Hey Tendril" [options]
  node scripts/train-wakeword.ts --inspect path/to/model.onnx [--phrase "Hey Tendril"]

Options:
  -w, --phrase <text>          Wake phrase to train (e.g. "Hey Tendril")
      --id <slug>              Model id (default: snake_case of phrase)
      --label <text>           Human label in the phrase menu (default: Title Case)
  -l, --language <code>        ISO 639-1 phrase language (default: en)
      --pronounce WORD=ARPA    Custom English pronunciation (repeatable, e.g. "tendril=T EH1 N D R AH0 L")
      --say <text>             Phonetic spelling for non-English languages
      --hard-negative <text>   Confusable phrase that must NOT wake (repeatable)
      --steps <n>              Fine-tuning steps (default: 5000)
      --clips <multiplier>     Multiply training clip count (e.g. 1.0, 2.0)
  -o, --out <dir>              Output directory for trained .onnx (default: .build/wakeword-models)
      --preview                Only generate pronunciation preview clips and stop
      --yes                    Skip interactive pronunciation confirmation
      --dry-run                Print exact commands without running them
      --inspect <file.onnx>    Verify & hash an existing LiveKit WakeWord 2 .onnx file

No CUDA GPU or Apple Silicon Mac locally?
  Use the official Colab notebook and then run --inspect on the downloaded .onnx:
  ${COLAB_URL}
`);
    return;
  }

  const threshold = values.threshold ? Number(values.threshold) : undefined;
  const debounceSec = values.debounce ? Number(values.debounce) : undefined;

  if (values.inspect) {
    await inspectModel(values.inspect, { id: values.id, phrase: values.phrase, label: values.label, threshold, debounceSec });
    return;
  }

  const phrase = values.phrase!.trim();
  const id = values.id || slugifyPhrase(phrase);
  const label = values.label || titleCase(phrase);
  const outDir = resolve(values.out!);
  const dryRun = values['dry-run'];

  if (!dryRun) {
    const uvCheck = spawnSync('uv', ['--version'], { stdio: 'pipe' });
    if (uvCheck.status !== 0) {
      throw new Error(`"uv" is required for local LiveKit WakeWord 2 training (https://docs.astral.sh/uv/).\nOr train in Colab: ${COLAB_URL}`);
    }
    if (!process.env.LIVEKIT_API_KEY || !process.env.LIVEKIT_API_SECRET || !process.env.LIVEKIT_URL) {
      throw new Error(
        'LiveKit Inference TTS credentials are required for synthetic training speech generation.\n'
        + 'Set LIVEKIT_URL, LIVEKIT_API_KEY, and LIVEKIT_API_SECRET (from https://cloud.livekit.io), or pass --dry-run.\n'
        + `Colab notebook alternative: ${COLAB_URL}`,
      );
    }
    await mkdir(outDir, { recursive: true });
  }

  const baseArgs = ['--from', 'livekit-wakeword[train]', 'livekit-wakeword'];
  const setupArgs = [...baseArgs, 'setup', '--wakeword', phrase, '--language', values.language!, '--eval'];
  for (const p of values.pronounce ?? []) setupArgs.push('--pronounce', p);
  if (values.say) setupArgs.push('--say', values.say);
  for (const neg of values['hard-negative'] ?? []) setupArgs.push('--hard-negative', neg);
  if (values.clips) setupArgs.push('--clips', values.clips);
  if (values.preview) setupArgs.push('--preview');
  if (values.yes) setupArgs.push('--yes');

  runCommand('uvx', setupArgs, outDir, dryRun);
  if (values.preview) return;

  runCommand('uvx', [...baseArgs, 'train', '--wakeword', phrase, '--type', 'standard', '--steps', values.steps!, '--out', outDir], outDir, dryRun);
  runCommand('uvx', [...baseArgs, 'eval', '--wakeword', phrase, '--type', 'standard', '--json'], outDir, dryRun);

  const expectedFile = join(outDir, `${slugifyPhrase(phrase)}.onnx`);
  if (dryRun) {
    console.log(`\nAfter training finishes, inspect & hash the exported model with:\n  node scripts/train-wakeword.ts --inspect ${JSON.stringify(expectedFile)} --id ${id} --phrase ${JSON.stringify(phrase)} --label ${JSON.stringify(label)}`);
    console.log(`\nColab notebook (if training without a local GPU):\n  ${COLAB_URL}`);
    return;
  }

  if (existsSync(expectedFile)) {
    await inspectModel(expectedFile, { id, phrase, label, threshold, debounceSec });
  } else {
    console.log(`\nTraining finished. Run --inspect on the exported .onnx file in ${outDir} to generate your Tendriller voice config.`);
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
