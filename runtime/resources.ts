// Optional runtime resources are immutable, explicitly declared dependencies.
// Installers and tests consume this registry; serving does not depend on which
// release happens to be deployed today.

export interface RuntimeResourceDescriptor {
  readonly name: string;
  readonly type: string;
  readonly size: number;
  readonly etag: string;
  readonly sha256: string;
  readonly source: string;
}

export interface RuntimeResource extends RuntimeResourceDescriptor {
  readonly url: string;
}

export interface TinyAsrPackEntry {
  readonly id: string;
  readonly name: string;
  readonly file: string;
  readonly languages: readonly string[];
  readonly size: number;
  readonly sha256: string;
  readonly etag?: string;
  readonly url: string;
  readonly source: string;
  /** True when mirrored in the host's default R2 RUNTIME_RESOURCES set. */
  readonly hosted: boolean;
}

export interface WakeWordModelEntry {
  readonly id: string;
  readonly label: string;
  readonly phrase: string;
  readonly name: string;
  readonly size: number;
  readonly etag: string;
  readonly sha256: string;
  readonly url: string;
  readonly source: string;
  readonly threshold: number;
  readonly debounceSec: number;
}

export interface RuntimeFeatures {
  readonly speech: {
    readonly model: string;
    readonly url: string;
    readonly sha256: string;
    readonly size: number;
    readonly total_size: number;
    readonly languages: readonly string[];
    readonly engine: {
      readonly script: string;
      readonly script_sha256: string;
      readonly script_size: number;
      readonly wasm: string;
      readonly wasm_sha256: string;
      readonly wasm_size: number;
    };
  };
  readonly tinyasr: {
    readonly model: string;
    readonly default_pack: string;
    readonly total_size: number;
    readonly languages: readonly string[];
    readonly engine: {
      readonly wasm: string;
      readonly wasm_sha256: string;
      readonly wasm_size: number;
      readonly wasm_relaxed: string;
      readonly wasm_relaxed_sha256: string;
      readonly wasm_relaxed_size: number;
      readonly vad: string;
      readonly vad_sha256: string;
      readonly vad_size: number;
    };
    readonly default_pack_meta: {
      readonly id: string;
      readonly url: string;
      readonly sha256: string;
      readonly size: number;
      readonly languages: readonly string[];
    };
  };
  readonly wakeword: {
    readonly engine: string;
    readonly version: string;
    readonly default_model: string;
    readonly engine_size: number;
    readonly ort: {
      readonly script: string;
      readonly script_sha256: string;
      readonly script_size: number;
      readonly glue: string;
      readonly glue_sha256: string;
      readonly glue_size: number;
      readonly wasm: string;
      readonly wasm_sha256: string;
      readonly wasm_size: number;
    };
    readonly models: readonly {
      readonly id: string;
      readonly label: string;
      readonly phrase: string;
      readonly url: string;
      readonly sha256: string;
      readonly size: number;
      readonly threshold: number;
      readonly debounceSec: number;
    }[];
  };
  readonly atlasTts: {
    readonly model: string;
    readonly sample_rate: number;
    readonly total_size: number;
    readonly languages: readonly string[];
    readonly wasm: {
      readonly path: string;
      readonly sha256: string;
      readonly size: number;
    };
    readonly weights: {
      readonly url: string;
      readonly sha256: string;
      readonly size: number;
      readonly source: string;
    };
    readonly front: {
      readonly url: string;
      readonly sha256: string;
      readonly size: number;
      readonly source: string;
    };
  };
}

const address = (file: { readonly sha256: string; readonly name: string }): string =>
  `_tendril/assets/${file.sha256}/${file.name}`;

// ── 1. Cactus Whistle v4 (lightweight 18.2 MB selectable ASR option) ────────
const cactusEngineCommit = '1a028f5a3972b67dd8d8752f882113d475e7ec4c';
const whistleModelCommit = 'ad73f1468dd5203791e0cc81d31544c553563645';
// Size and single-PUT R2 ETags are computed from the SHA-256-verified source bytes.
const cactusScript: RuntimeResourceDescriptor = {
  name: 'cactus.js', type: 'text/javascript',
  size: 63150, etag: '548737685a0ba6a00c90a6d43142e811',
  sha256: 'bb61bcf0c48712bfb9cd0ade8f0748889dfde9944ac308220f42afbc605f82bc',
  source: `https://huggingface.co/Cactus-Compute/cactus/resolve/${cactusEngineCommit}/releases/4.0.0/wasm/cactus.js`,
};
const cactusWasm: RuntimeResourceDescriptor = {
  name: 'cactus.wasm', type: 'application/wasm',
  size: 1241703, etag: 'aa662cc203cb8cea213655de1907da1a',
  sha256: '4198b30795ded7739fe6c9e80bf26d5a844767c081574d40c8dc0487cde8b4b6',
  source: `https://huggingface.co/Cactus-Compute/cactus/resolve/${cactusEngineCommit}/releases/4.0.0/wasm/cactus.wasm`,
};
const whistleWeights: RuntimeResourceDescriptor = {
  name: 'whistle.cact', type: 'application/octet-stream',
  size: 16919407, etag: '6abaa7e6e7eafd6f0d0d0cae3a28db62',
  sha256: 'b6e02f048568ac5d01a2042556c658061e699acbc0aa2a1439f52f3d461dffeb',
  source: `https://huggingface.co/Cactus-Compute/whistle/resolve/${whistleModelCommit}/whistle.cact`,
};

// ── 2. Telegram TinyASR v10 (default on-device streaming ASR, Apache-2.0) ───
const tinyasrRepoCommit = 'c2e03f26442ab2e4b9e14c3919a85eede2f86d84';
const tinyasrHfCommit = '0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239';
const tinyasrWasm: RuntimeResourceDescriptor = {
  name: 'tinyasr.wasm', type: 'application/wasm',
  size: 885977, etag: '9f0e699fb2d2ce80276764cfecbc27a5',
  sha256: 'feaf674f85b66ff80243397f3c10f103d5eef92ffae277490601ea45af2eb0e7',
  source: `https://raw.githubusercontent.com/dkaraush/tinyasr/${tinyasrRepoCommit}/web/tinyasr.wasm`,
};
const tinyasrRelaxedWasm: RuntimeResourceDescriptor = {
  name: 'tinyasr-relaxed.wasm', type: 'application/wasm',
  size: 881201, etag: '1bb3702d5e6aa03b405210c5a0cde8f2',
  sha256: '02f5b68c069a71596817992adfdfeb1657e979b39fdb9463c48ecbef7acf1e1d',
  source: `https://raw.githubusercontent.com/dkaraush/tinyasr/${tinyasrRepoCommit}/web/tinyasr-relaxed.wasm`,
};
const sileroVadGz: RuntimeResourceDescriptor = {
  name: 'silero_vad.onnx.gz', type: 'application/octet-stream',
  size: 1936861, etag: 'ddf6cdd2283a6813243d11fa8f48caa4',
  sha256: '4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13',
  source: `https://huggingface.co/TelegramMessenger/TinyASR/resolve/${tinyasrHfCommit}/models/silero_vad.onnx.gz`,
};
const tinyasrDefaultPackFile: RuntimeResourceDescriptor = {
  name: 'en-es-it-pt.tzf.gz', type: 'application/octet-stream',
  size: 32201841, etag: 'd48b455db3b5959c019810de8bf954ae',
  sha256: '7f2dcfcf16abd076769291aff538afa48ae08697c1ec69b90c7b9896f28b2e20',
  source: `https://huggingface.co/TelegramMessenger/TinyASR/resolve/${tinyasrHfCommit}/models/en-es-it-pt.tzf.gz`,
};

const rawTinyAsrPacks: ReadonlyArray<{
  readonly id: string;
  readonly name: string;
  readonly languages: readonly string[];
  readonly size: number;
  readonly sha256: string;
  readonly etag?: string;
  readonly hosted?: boolean;
}> = [
  { id: 'en-es-it-pt', name: 'English, Spanish, Italian, Portuguese', languages: ['en', 'es', 'it', 'pt'], size: 32201841, etag: 'd48b455db3b5959c019810de8bf954ae', sha256: '7f2dcfcf16abd076769291aff538afa48ae08697c1ec69b90c7b9896f28b2e20', hosted: true },
  { id: 'fr-de', name: 'French, German', languages: ['fr', 'de'], size: 32274593, sha256: 'bad824503ae2250abab9004e36e863746e540209e01200a2294314e185a6b226' },
  { id: 'nl-sv-no-da-is-af', name: 'Dutch, Swedish, Norwegian, Danish, Icelandic, Afrikaans', languages: ['nl', 'sv', 'no-Bokmål', 'no-Nynorsk', 'nb', 'nn', 'no', 'da', 'is', 'af'], size: 38278216, sha256: 'f3953e13b986071c11fc333ae6d9ca973fc0a67e9364fb5203e4ac7082e8d234' },
  { id: 'pl-cs-sk', name: 'Polish, Czech, Slovak', languages: ['pl', 'cs', 'sk'], size: 31813763, sha256: '66ecf9a7b787e9dc77e8b1eb56357e38f309101ea8c531825b34961f8da891fd' },
  { id: 'en-ru-uk', name: 'English, Russian, Ukrainian', languages: ['en', 'ru', 'uk'], size: 33400935, etag: '33957aa4682531e6a8e307143a3111c2', sha256: '5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53' },
  { id: 'ja', name: 'Japanese (Standard, Hiragana, Katakana)', languages: ['ja', 'ja-Hira', 'ja-Kana'], size: 38764152, sha256: 'a45ae9ceefd835f445129186d305162ee40a2c7603b2c8bd762e4a51cbb303d7' },
  { id: 'ko', name: 'Korean', languages: ['ko'], size: 37771646, sha256: '90628502ceb88b0d06f7d47a0d01f2a2c5be7ff5df940050c8a58837396a24f0' },
  { id: 'zh', name: 'Chinese (Simplified, Traditional)', languages: ['zh-Hans', 'zh-Hant', 'zh'], size: 37248428, sha256: '533cd1ccf30fc6f4e0308dfa81f80f0323bacc51a927c1850a24e7a8e176bb59' },
  { id: 'yue', name: 'Cantonese', languages: ['yue'], size: 39728127, sha256: '8e7cce5aed5c546930259bb7f0eb5073b72194c2a403775b5b30e00c32fec29e' },
  { id: 'ar', name: 'Arabic (standard + dialects)', languages: ['ar', 'ar-EG', 'ar-Levantine', 'ar-Gulf', 'ar-IQ', 'ar-MA', 'ar-DZ', 'ar-TN', 'ar-LY', 'ar-SD', 'ar-YE', 'ar-MR'], size: 31288180, sha256: 'ab77dcb6a17fd2b4b0d0ecf1534f6b1147ab28dbabcd6e5a4c4340bdd5eeb4e3' },
  { id: 'hi-mr-ur', name: 'Hindi, Marathi, Urdu', languages: ['hi', 'hi-Deva', 'mr', 'mr-Deva', 'ur'], size: 31845582, sha256: 'e3e961db0dfb0fc7508b70015280a1e7aae97d5a458840ca08b7d475e59a94ed' },
  { id: 'tr-az', name: 'Turkish, Azerbaijani', languages: ['tr', 'az'], size: 31313496, sha256: '8c24de3262e4615cb0734a32be7ebf9e48eaddf60d9a9bfd4f95d16bb0691a78' },
  { id: 'id-ms', name: 'Indonesian, Malay', languages: ['id', 'ms'], size: 31307736, sha256: '5f4dc3a9a59b4ffbac3dfcef3cbd487c1859cb3967f38c1400e7a85230ae7eac' },
  { id: 'vi', name: 'Vietnamese', languages: ['vi'], size: 36794068, sha256: '57435cb0ccc03aabd571b15fe550dcb5474f7abc75d4e7f541aaa7d5cf6d25fe' },
  { id: 'th-lo', name: 'Thai, Lao', languages: ['th', 'lo'], size: 36804870, sha256: '0293cfe94a3a344c308365e348570427d6436f7bcc737da961d69eedc4c2b7d8' },
  { id: 'he', name: 'Hebrew', languages: ['he'], size: 37799563, sha256: 'dcda824d137c690816796803af6dfccaab82beb3a1d9387e446803b12aa2d365' },
  { id: 'fa', name: 'Persian', languages: ['fa'], size: 35815690, sha256: '88dce8f9af55e337f325834222808017fe5764a35e5a8ac52375b4779808e71f' },
  { id: 'el', name: 'Greek', languages: ['el'], size: 35845004, sha256: 'd3f8672c1908d2bcc34c92ee33b32ea89deea0c0e94559b923d5b4a7f3cc2361' },
  { id: 'hu-fi-et', name: 'Hungarian, Finnish, Estonian', languages: ['hu', 'fi', 'et'], size: 37774766, sha256: '1a9748a89206e1dd0d34111d36e9c26e6ce81118da9258287601adcaaebca353' },
  { id: 'ro-sq', name: 'Romanian, Albanian', languages: ['ro', 'sq'], size: 36809390, sha256: '3ded1e7a2330cf38ebabbf1521d90f91ab6f3c32fbf01be009910fc190546d91' },
  { id: 'bg-sr-hr-bs-sl-mk', name: 'Bulgarian, Serbian, Croatian, Bosnian, Slovenian, Macedonian', languages: ['bg', 'sr', 'sr_latn', 'hr', 'bs', 'sl', 'mk'], size: 36792910, sha256: '5a0818f88129b4ca15a6e5684901329a056661d9b8b8025d69ac8bb242d9d189' },
  { id: 'lt-lv', name: 'Lithuanian, Latvian', languages: ['lt', 'lv'], size: 36807639, sha256: '908d833e27a77289c20ff114b9567e45836d33eb7b79af037df649906b7d6991' },
  { id: 'ka-hy', name: 'Georgian, Armenian', languages: ['ka', 'hy'], size: 36813389, sha256: '28977ea8f4dae34968e1bc8f717dc8c34773fdbad97e5991c4fa369e22e5d73b' },
  { id: 'bn', name: 'Bengali', languages: ['bn'], size: 35834382, sha256: 'acf676cdf33b97072f83224a5af7af105f1a4d86d7e448b6a4afc5d387cba791' },
  { id: 'gu-bn-pa-si-or-as', name: 'Gujarati, Bengali, Punjabi, Sinhala, Odia, Assamese', languages: ['gu', 'pa', 'si', 'or', 'as'], size: 38290793, sha256: '5199fb8981ed019731d7baa1b078043607814b9c10ee76f0ef741a4583d9c83d' },
  { id: 'ta-te-kn-ml', name: 'Tamil, Telugu, Kannada, Malayalam', languages: ['ta', 'te', 'kn', 'ml'], size: 38749394, sha256: '650a602c38c3472f0edc7aed79419fa059dc1b8887dc2e49e2333503add04853' },
  { id: 'my', name: 'Burmese', languages: ['my'], size: 35838550, sha256: 'd0deec7b8c745e5f66424c3b98e745d300b0c5f881372a040216dfcbdffda7ce' },
  { id: 'en-km', name: 'Khmer', languages: ['km'], size: 30127841, sha256: '3c967ecf85208ef859f8610084df306b844f01a82f072aeda1413f960774d590' },
  { id: 'uz', name: 'Uzbek', languages: ['uz-Latn', 'uz-Latin-Russian', 'uz-Cyrl', 'uz'], size: 34192838, sha256: '28593eb4d94907077162a508c3953913e25ee1ae7e1c49888812e86e4a955546' },
  { id: 'kk-ky', name: 'Kazakh, Kyrgyz', languages: ['kk', 'ky'], size: 37766858, sha256: '9af0bc3bb49824d7c5e02a9f81118b19d5d8984af75479a8ab18e8e0ccc7bd12' },
  { id: 'ku', name: 'Kurdish (Kurmanji, Sorani)', languages: ['ku-Kurmanji', 'ku-Sorani'], size: 36787158, sha256: '142e1985f19571e75761fecd7d40d27d67f6c21090e4245cdebbb28205b08ae8' },
  { id: 'tt-ba', name: 'Tatar, Bashkir', languages: ['tt', 'ba'], size: 37754681, sha256: '3417ec872ce7cd9fff0935534a01d788d05b66d5c3e1b6c84f2b46d020442052' },
  { id: 'mn', name: 'Mongolian', languages: ['mn'], size: 36715471, sha256: '4ad0c074a4996f2e7de27a96504b5967fb53dc218b1c701c7c7b34d87f50f295' },
  { id: 'tg', name: 'Tajik', languages: ['tg'], size: 36742394, sha256: '362f72d70df36b7c7dfeb78b440165d2c3035468dcb39eed0997aa371ebe2f69' },
  { id: 'tk', name: 'Turkmen', languages: ['tk'], size: 36778359, sha256: '17c8a03f92f6a80f3d20536fea81b685b8fe801f7b2226c767cf0f27fb27c967' },
  { id: 'am', name: 'Amharic', languages: ['am'], size: 36730123, sha256: '51a75b6df8bdc1b1d220015c5a9849499dfe63b8e1c59b7e9d4fa5777f6bb827' },
  { id: 'be', name: 'Belarusian', languages: ['be'], size: 36771925, sha256: '550c75a2e67f7d9a8f9a294a30d174ea3d4e6823035ce7905581f034c406f744' },
];

export const TINYASR_PACK_CATALOG: readonly TinyAsrPackEntry[] = Object.freeze(
  rawTinyAsrPacks.map(pack => {
    const file = `${pack.id}.tzf.gz`;
    return Object.freeze({
      id: pack.id,
      name: pack.name,
      file,
      languages: Object.freeze([...pack.languages]),
      size: pack.size,
      sha256: pack.sha256,
      ...(pack.etag ? { etag: pack.etag } : {}),
      url: address({ sha256: pack.sha256, name: file }),
      source: `https://huggingface.co/TelegramMessenger/TinyASR/resolve/${tinyasrHfCommit}/models/${file}`,
      hosted: pack.hosted === true,
    });
  }),
);

// ── 3. LiveKit WakeWord 2 (v2.2.0, Apache-2.0) + ONNX Runtime Web (MIT) ─────
const ortVersion = '1.31.1';
const ortScript: RuntimeResourceDescriptor = {
  name: 'ort.wasm.min.js', type: 'text/javascript',
  size: 53796, etag: 'adbb3264c03616633fb113acb5ac03a3',
  sha256: 'b8a78c408c40da65fdc8ba0846f7b2948e92a4c6d6b23cc8e4165e428ad95443',
  source: `https://unpkg.com/onnxruntime-web@${ortVersion}/dist/ort.wasm.min.js`,
};
const ortGlue: RuntimeResourceDescriptor = {
  name: 'ort-wasm-simd-threaded.mjs', type: 'text/javascript',
  size: 24738, etag: '15c3086f3c051eb69f357ae566f8c6f9',
  sha256: '30ed0b5cd1182ede931fea448afb567d4dc705ec957af09f108a2be5f770dac3',
  source: `https://unpkg.com/onnxruntime-web@${ortVersion}/dist/ort-wasm-simd-threaded.mjs`,
};
const ortWasm: RuntimeResourceDescriptor = {
  name: 'ort-wasm-simd-threaded.wasm', type: 'application/wasm',
  size: 14848852, etag: '2d9c0f24c870671b2e2a61459d99d76b',
  sha256: '4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d',
  source: `https://unpkg.com/onnxruntime-web@${ortVersion}/dist/ort-wasm-simd-threaded.wasm`,
};

const wakewordVersion = 'v2.2.0';
const heyJarvisModel: RuntimeResourceDescriptor = {
  name: 'hey_jarvis.onnx', type: 'application/octet-stream',
  size: 7406177, etag: 'b2b3e5ea09bbe07f1803e6692a5da8f6',
  sha256: '8b554c50809888ac14f67fa21acc3bd85e58f5678ee4f2be5d0041f9a2e62843',
  source: `https://github.com/livekit/livekit-wakeword/releases/download/${wakewordVersion}/hey_jarvis.onnx`,
};
const heyLivekitModel: RuntimeResourceDescriptor = {
  name: 'hey_livekit.onnx', type: 'application/octet-stream',
  size: 7406178, etag: '2ed27f7ae3bf3b7df0def3e8d2c9ce54',
  sha256: '6ca579367f62792a5e6d981a10751e6deedd7b2f7a00b08342b7fcd9bb867231',
  source: `https://github.com/livekit/livekit-wakeword/releases/download/${wakewordVersion}/hey_livekit.onnx`,
};

export const WAKEWORD_MODEL_CATALOG: readonly WakeWordModelEntry[] = Object.freeze([
  Object.freeze({
    id: 'hey_jarvis',
    label: 'Hey Jarvis',
    phrase: 'Hey Jarvis',
    ...heyJarvisModel,
    url: address(heyJarvisModel),
    threshold: 0.5,
    debounceSec: 2.0,
  }),
  Object.freeze({
    id: 'hey_livekit',
    label: 'Hey LiveKit',
    phrase: 'Hey LiveKit',
    ...heyLivekitModel,
    url: address(heyLivekitModel),
    threshold: 0.5,
    debounceSec: 2.0,
  }),
]);

// ── 4. Atlas TTS (devpatel19/atlas-tts, Apache-2.0 — fast thin-client CPU WASM TTS) ──
const atlasTtsCommit = 'ec592d07d5832b43ffde3f768a8e1b5aa1f8a5fa';
const atlasWasmInfo = Object.freeze({
  path: 'tts/atlas-tts.wasm',
  size: 781307,
  sha256: 'c1ba3e5ed01b200196549d09f79c68e4facbdafe921428e68e3dd1d0caf55872',
});
const atlasWeights: RuntimeResourceDescriptor = {
  name: 'atlas-weights.bin', type: 'application/octet-stream',
  size: 3781184, etag: '6ee7a7c7ed6b554af7b461ed04be0a59',
  sha256: '407e36c0568e2cb517cd6605ab99eeca32c0d65f558205f7a2c3fbf9b69cfc04',
  source: `https://huggingface.co/devpatel19/atlas-tts/resolve/${atlasTtsCommit}/atlas_tts/data/weights.bin`,
};
const atlasFront: RuntimeResourceDescriptor = {
  name: 'atlas-front.bin', type: 'application/octet-stream',
  size: 5134366, etag: 'a3cdd4409925f4dde81037208c3655a8',
  sha256: 'c542d979e4bfc434d19783f423eecdac8f5bad75bf2e71b63e6e9aebdd8c8004',
  source: `https://huggingface.co/devpatel19/atlas-tts/resolve/${atlasTtsCommit}/atlas_tts/data/front.bin`,
};

export const RUNTIME_RESOURCES: readonly RuntimeResource[] = Object.freeze(
  [
    cactusScript, cactusWasm, whistleWeights,
    tinyasrWasm, tinyasrRelaxedWasm, sileroVadGz, tinyasrDefaultPackFile,
    ortScript, ortGlue, ortWasm, heyJarvisModel, heyLivekitModel,
    atlasWeights, atlasFront,
  ].map(file => Object.freeze({ ...file, url: address(file) })),
);

const allTinyAsrLanguages: readonly string[] = Object.freeze([
  ...new Set(TINYASR_PACK_CATALOG.flatMap(p => p.languages)),
]);

export const RUNTIME_FEATURES: RuntimeFeatures = Object.freeze({
  speech: {
    model: 'cactus-whistle-v4', url: address(whistleWeights), sha256: whistleWeights.sha256, size: whistleWeights.size,
    total_size: cactusScript.size + cactusWasm.size + whistleWeights.size,
    languages: ['en', 'de', 'fr', 'es', 'it', 'nl', 'pl'],
    engine: {
      script: address(cactusScript), script_sha256: cactusScript.sha256, script_size: cactusScript.size,
      wasm: address(cactusWasm), wasm_sha256: cactusWasm.sha256, wasm_size: cactusWasm.size,
    },
  },
  tinyasr: {
    model: 'telegram-tinyasr-v10',
    default_pack: 'en-es-it-pt',
    total_size: tinyasrWasm.size + sileroVadGz.size + tinyasrDefaultPackFile.size,
    languages: allTinyAsrLanguages,
    engine: {
      wasm: address(tinyasrWasm), wasm_sha256: tinyasrWasm.sha256, wasm_size: tinyasrWasm.size,
      wasm_relaxed: address(tinyasrRelaxedWasm), wasm_relaxed_sha256: tinyasrRelaxedWasm.sha256, wasm_relaxed_size: tinyasrRelaxedWasm.size,
      vad: address(sileroVadGz), vad_sha256: sileroVadGz.sha256, vad_size: sileroVadGz.size,
    },
    default_pack_meta: {
      id: 'en-es-it-pt',
      url: address(tinyasrDefaultPackFile),
      sha256: tinyasrDefaultPackFile.sha256,
      size: tinyasrDefaultPackFile.size,
      languages: ['en', 'es', 'it', 'pt'],
    },
  },
  wakeword: {
    engine: 'livekit-wakeword-v2',
    version: '2.2.0',
    default_model: 'hey_jarvis',
    engine_size: ortScript.size + ortGlue.size + ortWasm.size,
    ort: {
      script: address(ortScript), script_sha256: ortScript.sha256, script_size: ortScript.size,
      glue: address(ortGlue), glue_sha256: ortGlue.sha256, glue_size: ortGlue.size,
      wasm: address(ortWasm), wasm_sha256: ortWasm.sha256, wasm_size: ortWasm.size,
    },
    models: WAKEWORD_MODEL_CATALOG.map(({ id, label, phrase, url, sha256, size, threshold, debounceSec }) =>
      Object.freeze({ id, label, phrase, url, sha256, size, threshold, debounceSec }),
    ),
  },
  atlasTts: {
    model: 'atlas-tts-en-v1',
    sample_rate: 24000,
    total_size: atlasWasmInfo.size + atlasWeights.size + atlasFront.size,
    languages: ['en'],
    wasm: atlasWasmInfo,
    weights: {
      url: address(atlasWeights),
      sha256: atlasWeights.sha256,
      size: atlasWeights.size,
      source: atlasWeights.source,
    },
    front: {
      url: address(atlasFront),
      sha256: atlasFront.sha256,
      size: atlasFront.size,
      source: atlasFront.source,
    },
  },
});
