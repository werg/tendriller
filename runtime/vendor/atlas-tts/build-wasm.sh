#!/usr/bin/env bash
# Reproducibly compile devpatel19/atlas-tts (Apache-2.0) to freestanding
# wasm32-unknown-unknown with WASM SIMD128 kernels.
#
# Requirements:
#   - Blood compiler 0.0.26 (`blood` on PATH or BLOOD_BIN=/path/to/blood)
#   - Clang 16+ (avoid Clang 23.1.0; Clang 21.1.8 recommended) + wasm-ld
#
# Output:
#   runtime/vendor/atlas-tts/atlas-tts.wasm
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
UPSTREAM_REPO="https://huggingface.co/devpatel19/atlas-tts"
UPSTREAM_REV="ec592d07d5832b43ffde3f768a8e1b5aa1f8a5fa"
BLOOD_BIN="${BLOOD_BIN:-blood}"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

git clone --depth 1 "$UPSTREAM_REPO" "$WORK/upstream"
git -C "$WORK/upstream" fetch --depth 1 origin "$UPSTREAM_REV"
git -C "$WORK/upstream" checkout --detach "$UPSTREAM_REV"

cp -r "$WORK/upstream/engine" "$WORK/build"
mkdir -p "$WORK/build/wasm"
cp "$HERE/wasm.c" "$WORK/build/cpu/wasm.c"
cp "$HERE/wasm/main.blood" "$WORK/build/wasm/main.blood"
cp "$HERE/wasm/package.blood" "$WORK/build/wasm/package.blood"

cat > "$WORK/build/cpu/package.blood" <<'EOF'
Package {
    name: "voca"
    entry: "voca.main"
    ffi: Ffi {
        symbols: ["cblas_sgemm", "BLASSetThreading", "voca_mul16", "voca_mul32", "voca_narrow", "vDSP_DFT_zrop_CreateSetup", "vDSP_DFT_Execute"]
        common: Link { c_sources: ["wasm.c"] }
    }
}
EOF

cat > "$WORK/build/workspace.blood" <<'EOF'
Workspace { members: ["wasm", "front", "cpu"] }
EOF

# Skip unused f16 weight/activation buffers on wasm32 (voca_narrow() == 0 always runs exact f32),
# cutting WASM linear memory footprint from ~74 MiB to ~55 MiB with identical f32 output.
python3 - "$WORK/build/cpu" <<'PY'
import pathlib, sys
root = pathlib.Path(sys.argv[1])

m = (root / "model.blood").read_text()
old_m = """fn Linear.new(k: u64, n: u64, move w: Vec<f32>, move b: Vec<f32>) -> Linear {
    let w16 = Vec.filled<f16>(w.len() + 64, 0.0)
    for i in 0..w.len() { w16[i] = w[i].to_f16() }
    let b16 = Vec.filled<f16>(b.len() + 64, 0.0)
    for i in 0..b.len() { b16[i] = b[i].to_f16() }
    Linear { k, n, w, b, w16, b16, packed: [] }
}"""
new_m = """fn Linear.new(k: u64, n: u64, move w: Vec<f32>, move b: Vec<f32>) -> Linear {
    Linear { k, n, w, b, w16: [], b16: [], packed: [] }
}"""
assert old_m in m
(root / "model.blood").write_text(m.replace(old_m, new_m, 1))

l = (root / "layer.blood").read_text()
old_l = """    let turns = turns(rows, width / 2)
    let turns16 = zeros16(width * line)
    for r in 0..rows { for i in 0..width { turns16[i * line + r] = turns[r * width + i].to_f16() } }
    let band = std.num.min(rows, BAND.saturating_add(reach.saturating_mul(2))) + 4
    Space {
        size, rows, line, x: zeros(c * line), out: zeros(c * line), room: zeros(2 * line), turns16,
        t16: zeros16(c * line), qk16: zeros16(2 * c * line), heads16: zeros16(c * line), o16: zeros16(c * line),
        u16: zeros16(LEAD + c * line), y16: zeros16(c * line), v16: zeros16((rows + 1) * c),
        scores16: zeros16(seen * BLOCK), wide16: zeros16(size.wide * CHUNK),
        exact: if exact {
            .Some(Exact {
                line: band, x: zeros(rows * c), t: zeros(rows * c), qkv: zeros(rows * 3 * c), heads: zeros(rows * c), scores: zeros(BAND * band),
                u: zeros((rows + 2 * HALO) * c), y: zeros(BAND * c), wide: zeros(BAND * size.wide), turns,
            })"""
new_l = """    let turns = if reach == 0 { [] } else { turns(rows, width / 2) }
    let turns16 = if exact { [] } else { zeros16(width * line) }
    if !exact && reach != 0 {
        for r in 0..rows { for i in 0..width { turns16[i * line + r] = turns[r * width + i].to_f16() } }
    }
    let band = std.num.min(rows, BAND.saturating_add(reach.saturating_mul(2))) + 4
    let no_attn = exact && reach == 0
    Space {
        size, rows, line,
        x: if no_attn { [] } else { zeros(c * line) },
        out: if no_attn { [] } else { zeros(c * line) },
        room: if no_attn { [] } else { zeros(2 * line) },
        turns16,
        t16: if exact { [] } else { zeros16(c * line) },
        qk16: if exact { [] } else { zeros16(2 * c * line) },
        heads16: if exact { [] } else { zeros16(c * line) },
        o16: if exact { [] } else { zeros16(c * line) },
        u16: if exact { [] } else { zeros16(LEAD + c * line) },
        y16: if exact { [] } else { zeros16(c * line) },
        v16: if exact { [] } else { zeros16((rows + 1) * c) },
        scores16: if exact { [] } else { zeros16(seen * BLOCK) },
        wide16: if exact { [] } else { zeros16(size.wide * CHUNK) },
        exact: if exact {
            .Some(Exact {
                line: band, x: zeros(rows * c), t: zeros(rows * c),
                qkv: if no_attn { [] } else { zeros(rows * 3 * c) },
                heads: if no_attn { [] } else { zeros(rows * c) },
                scores: if no_attn { [] } else { zeros(BAND * band) },
                u: zeros((rows + 2 * HALO) * c), y: zeros(BAND * c), wide: zeros(BAND * size.wide), turns,
            })"""
assert old_l in l
(root / "layer.blood").write_text(l.replace(old_l, new_l, 1))

t = (root / "text.blood").read_text()
old_t = """    Text {
        space, states16: zeros16(LEAD + size.c * line), middle16: zeros16(LEAD + p * line), conv16: zeros16(p * line),
        conv: zeros(p * line), middle: zeros(p * line), out: zeros(2 * line),"""
new_t = """    Text {
        space,
        states16: if exact { [] } else { zeros16(LEAD + size.c * line) },
        middle16: if exact { [] } else { zeros16(LEAD + p * line) },
        conv16: if exact { [] } else { zeros16(p * line) },
        conv: zeros(p * line), middle: zeros(p * line), out: zeros(2 * line),"""
assert old_t in t
(root / "text.blood").write_text(t.replace(old_t, new_t, 1))
PY

(cd "$WORK/build" && "$BLOOD_BIN" build atlas_web --emit cdylib --target wasm32-unknown-unknown --opt 3 -o "$HERE/atlas-tts.wasm")
chmod 644 "$HERE/atlas-tts.wasm"
sha256sum "$HERE/atlas-tts.wasm"
stat -c '%s %n' "$HERE/atlas-tts.wasm"
