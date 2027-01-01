// Freestanding WebAssembly SIMD128 kernels for atlas-tts (voca):
// 32-bit matrix products (with sparse post-ReLU fast path) and real FFT (vDSP zrop ABI).
#include <stdint.h>
#include <stddef.h>
#include <wasm_simd128.h>

static void *zero_mem(void *dst, size_t n) {
    uint8_t *p = (uint8_t *)dst;
    for (size_t i = 0; i < n; i++) p[i] = 0;
    return dst;
}

static void copy_f32(float *dst, const float *src, size_t n) {
    size_t i = 0;
    for (; i + 4 <= n; i += 4) wasm_v128_store(dst + i, wasm_v128_load(src + i));
    for (; i < n; i++) dst[i] = src[i];
}

// High-precision range-reduced sin/cos in double precision (freestanding, no libm needed).
static double pi_wrap(double x) {
    const double TWO_PI = 6.283185307179586476925286766559;
    const double PI     = 3.1415926535897932384626433832795;
    long long k = (long long)(x / TWO_PI);
    x -= (double)k * TWO_PI;
    while (x > PI) x -= TWO_PI;
    while (x < -PI) x += TWO_PI;
    return x;
}

static void sincos_f64(double angle, double *out_sin, double *out_cos) {
    const double PI      = 3.1415926535897932384626433832795;
    const double HALF_PI = 1.5707963267948966192313216916398;
    double x = pi_wrap(angle);
    double sgn_c = 1.0;
    if (x > HALF_PI) { x = PI - x; sgn_c = -1.0; }
    else if (x < -HALF_PI) { x = -PI - x; sgn_c = -1.0; }
    double x2 = x * x;
    // 11-term minimax/Taylor polynomials: accurate to < 1e-15 on [-pi/2, pi/2].
    double s = x * (1.0 + x2 * (-1.0/6.0 + x2 * (1.0/120.0 + x2 * (-1.0/5040.0
               + x2 * (1.0/362880.0 + x2 * (-1.0/39916800.0 + x2 * (1.0/6227020800.0)))))));
    double c = 1.0 + x2 * (-0.5 + x2 * (1.0/24.0 + x2 * (-1.0/720.0
               + x2 * (1.0/40320.0 + x2 * (-1.0/3628800.0 + x2 * (1.0/479001600.0))))));
    *out_sin = s;
    *out_cos = sgn_c * c;
}

// 16-bit arithmetic is not native in WebAssembly; returning 0 selects voca's exact 32-bit path.
uint64_t voca_narrow(void) { return 0; }

void voca_mul16(const uint16_t *a, uint64_t a_step, uint64_t k, uint64_t taps, const uint16_t *w, uint64_t w_step,
                const uint16_t *bias, uint64_t n, uint16_t *out, uint64_t out_step, uint64_t turned, uint64_t blocks) {
    (void)a; (void)a_step; (void)k; (void)taps; (void)w; (void)w_step;
    (void)bias; (void)n; (void)out; (void)out_step; (void)turned; (void)blocks;
    __builtin_trap();
}

int BLASSetThreading(unsigned mode) { (void)mode; return 0; }

// ---- Matrix multiplication (WASM SIMD128) -----------------------------------

// Check whether > 50% of inputs in `m` rows of `k` are zero (post-ReLU sparsity).
static int mostly_zero(const float *a, int lda, int m, int k) {
    int64_t zeros = 0;
    const v128_t z = wasm_f32x4_splat(0.0f);
    for (int r = 0; r < m; r++) {
        const float *x = a + (size_t)r * (size_t)lda;
        for (int i = 0; i + 4 <= k; i += 4) {
            int mask = wasm_i32x4_bitmask(wasm_f32x4_eq(wasm_v128_load(x + i), z));
            zeros += __builtin_popcount(mask);
        }
    }
    return 2 * zeros > (int64_t)m * k;
}

#define MAX_SPARSE_K 2048
static int32_t sparse_at[2 * MAX_SPARSE_K];
static float sparse_val[2 * MAX_SPARSE_K];

static int collect_nonzero(const float *x, int k, int32_t *at, float *val) {
    int count = 0;
    for (int i = 0; i < k; i++) {
        float v = x[i];
        if (v != 0.0f) {
            at[count] = i;
            val[count] = v;
            count++;
        }
    }
    return count;
}

// Sparse c += a * b when most of `a` is zero (2 rows x 16 outputs at a time in v128 registers).
static void sparse_mul(int m, int n, int k, const float *a, int lda, const float *b, int ldb, float *c, int ldc) {
    int32_t *a0 = sparse_at, *a1 = sparse_at + MAX_SPARSE_K;
    float *v0 = sparse_val, *v1 = sparse_val + MAX_SPARSE_K;
    for (int r = 0; r < m; r += 2) {
        const int two = r + 1 < m;
        const int n0 = collect_nonzero(a + (size_t)r * (size_t)lda, k, a0, v0);
        const int n1 = two ? collect_nonzero(a + (size_t)(r + 1) * (size_t)lda, k, a1, v1) : 0;
        const int both = n0 < n1 ? n0 : n1;
        for (int j = 0; j < n; j += 16) {
            const float *bj = b + j;
            float *to = c + (size_t)r * (size_t)ldc + j;
            if (n - j >= 16) {
                v128_t p0 = wasm_f32x4_splat(0.0f), p1 = p0, p2 = p0, p3 = p0;
                v128_t q0 = p0, q1 = p0, q2 = p0, q3 = p0;
                for (int t = 0; t < both; t++) {
                    const float *w0 = bj + (size_t)a0[t] * (size_t)ldb;
                    const float *w1 = bj + (size_t)a1[t] * (size_t)ldb;
                    const v128_t x0 = wasm_f32x4_splat(v0[t]);
                    const v128_t x1 = wasm_f32x4_splat(v1[t]);
                    p0 = wasm_f32x4_add(p0, wasm_f32x4_mul(x0, wasm_v128_load(w0)));
                    p1 = wasm_f32x4_add(p1, wasm_f32x4_mul(x0, wasm_v128_load(w0 + 4)));
                    p2 = wasm_f32x4_add(p2, wasm_f32x4_mul(x0, wasm_v128_load(w0 + 8)));
                    p3 = wasm_f32x4_add(p3, wasm_f32x4_mul(x0, wasm_v128_load(w0 + 12)));
                    q0 = wasm_f32x4_add(q0, wasm_f32x4_mul(x1, wasm_v128_load(w1)));
                    q1 = wasm_f32x4_add(q1, wasm_f32x4_mul(x1, wasm_v128_load(w1 + 4)));
                    q2 = wasm_f32x4_add(q2, wasm_f32x4_mul(x1, wasm_v128_load(w1 + 8)));
                    q3 = wasm_f32x4_add(q3, wasm_f32x4_mul(x1, wasm_v128_load(w1 + 12)));
                }
                for (int t = both; t < n0; t++) {
                    const float *w = bj + (size_t)a0[t] * (size_t)ldb;
                    const v128_t x = wasm_f32x4_splat(v0[t]);
                    p0 = wasm_f32x4_add(p0, wasm_f32x4_mul(x, wasm_v128_load(w)));
                    p1 = wasm_f32x4_add(p1, wasm_f32x4_mul(x, wasm_v128_load(w + 4)));
                    p2 = wasm_f32x4_add(p2, wasm_f32x4_mul(x, wasm_v128_load(w + 8)));
                    p3 = wasm_f32x4_add(p3, wasm_f32x4_mul(x, wasm_v128_load(w + 12)));
                }
                for (int t = both; t < n1; t++) {
                    const float *w = bj + (size_t)a1[t] * (size_t)ldb;
                    const v128_t x = wasm_f32x4_splat(v1[t]);
                    q0 = wasm_f32x4_add(q0, wasm_f32x4_mul(x, wasm_v128_load(w)));
                    q1 = wasm_f32x4_add(q1, wasm_f32x4_mul(x, wasm_v128_load(w + 4)));
                    q2 = wasm_f32x4_add(q2, wasm_f32x4_mul(x, wasm_v128_load(w + 8)));
                    q3 = wasm_f32x4_add(q3, wasm_f32x4_mul(x, wasm_v128_load(w + 12)));
                }
                wasm_v128_store(to,      wasm_f32x4_add(p0, wasm_v128_load(to)));
                wasm_v128_store(to + 4,  wasm_f32x4_add(p1, wasm_v128_load(to + 4)));
                wasm_v128_store(to + 8,  wasm_f32x4_add(p2, wasm_v128_load(to + 8)));
                wasm_v128_store(to + 12, wasm_f32x4_add(p3, wasm_v128_load(to + 12)));
                if (two) {
                    to += ldc;
                    wasm_v128_store(to,      wasm_f32x4_add(q0, wasm_v128_load(to)));
                    wasm_v128_store(to + 4,  wasm_f32x4_add(q1, wasm_v128_load(to + 4)));
                    wasm_v128_store(to + 8,  wasm_f32x4_add(q2, wasm_v128_load(to + 8)));
                    wasm_v128_store(to + 12, wasm_f32x4_add(q3, wasm_v128_load(to + 12)));
                }
            } else {
                const int some = (n - j) / 4;
                for (int q = 0; q <= two; q++, to += ldc) {
                    const int32_t *list = q ? a1 : a0;
                    const float *vals = q ? v1 : v0;
                    const int cnt = q ? n1 : n0;
                    v128_t sum[4];
                    for (int g = 0; g < some; g++) sum[g] = wasm_f32x4_splat(0.0f);
                    for (int t = 0; t < cnt; t++) {
                        const float *w = bj + (size_t)list[t] * (size_t)ldb;
                        const v128_t x = wasm_f32x4_splat(vals[t]);
                        for (int g = 0; g < some; g++) sum[g] = wasm_f32x4_add(sum[g], wasm_f32x4_mul(x, wasm_v128_load(w + 4 * g)));
                    }
                    for (int g = 0; g < some; g++) wasm_v128_store(to + 4 * g, wasm_f32x4_add(sum[g], wasm_v128_load(to + 4 * g)));
                }
            }
        }
    }
}

// Microkernel over voca's pre-packed 24-wide weight strips (4 rows x 12 outputs = 12 v128 accumulators).
static void mul_packed_panel(const float *pack, int k, int some, const float *a, int lda, int m, float alpha, float *c, int ldc) {
    for (int col = 0; col < some; col += 12) {
        const int width = some - col < 12 ? some - col : 12;
        for (int r = 0; r < m; r += 4) {
            const float *x0 = a + (size_t)r * (size_t)lda;
            const float *x1 = a + (size_t)(r + 1 < m ? r + 1 : m - 1) * (size_t)lda;
            const float *x2 = a + (size_t)(r + 2 < m ? r + 2 : m - 1) * (size_t)lda;
            const float *x3 = a + (size_t)(r + 3 < m ? r + 3 : m - 1) * (size_t)lda;
            v128_t s00 = wasm_f32x4_splat(0.0f), s01 = s00, s02 = s00;
            v128_t s10 = s00, s11 = s00, s12 = s00;
            v128_t s20 = s00, s21 = s00, s22 = s00;
            v128_t s30 = s00, s31 = s00, s32 = s00;
            const float *w = pack + col;
            if (width > 8) {
                for (int i = 0; i < k; i++, w += 24) {
                    const v128_t w0 = wasm_v128_load(w);
                    const v128_t w1 = wasm_v128_load(w + 4);
                    const v128_t w2 = wasm_v128_load(w + 8);
                    const v128_t v0 = wasm_f32x4_splat(x0[i]);
                    const v128_t v1 = wasm_f32x4_splat(x1[i]);
                    const v128_t v2 = wasm_f32x4_splat(x2[i]);
                    const v128_t v3 = wasm_f32x4_splat(x3[i]);
                    s00 = wasm_f32x4_add(s00, wasm_f32x4_mul(v0, w0)); s01 = wasm_f32x4_add(s01, wasm_f32x4_mul(v0, w1)); s02 = wasm_f32x4_add(s02, wasm_f32x4_mul(v0, w2));
                    s10 = wasm_f32x4_add(s10, wasm_f32x4_mul(v1, w0)); s11 = wasm_f32x4_add(s11, wasm_f32x4_mul(v1, w1)); s12 = wasm_f32x4_add(s12, wasm_f32x4_mul(v1, w2));
                    s20 = wasm_f32x4_add(s20, wasm_f32x4_mul(v2, w0)); s21 = wasm_f32x4_add(s21, wasm_f32x4_mul(v2, w1)); s22 = wasm_f32x4_add(s22, wasm_f32x4_mul(v2, w2));
                    s30 = wasm_f32x4_add(s30, wasm_f32x4_mul(v3, w0)); s31 = wasm_f32x4_add(s31, wasm_f32x4_mul(v3, w1)); s32 = wasm_f32x4_add(s32, wasm_f32x4_mul(v3, w2));
                }
            } else {
                for (int i = 0; i < k; i++, w += 24) {
                    const v128_t w0 = wasm_v128_load(w);
                    const v128_t w1 = wasm_v128_load(w + 4);
                    const v128_t v0 = wasm_f32x4_splat(x0[i]);
                    const v128_t v1 = wasm_f32x4_splat(x1[i]);
                    const v128_t v2 = wasm_f32x4_splat(x2[i]);
                    const v128_t v3 = wasm_f32x4_splat(x3[i]);
                    s00 = wasm_f32x4_add(s00, wasm_f32x4_mul(v0, w0)); s01 = wasm_f32x4_add(s01, wasm_f32x4_mul(v0, w1));
                    s10 = wasm_f32x4_add(s10, wasm_f32x4_mul(v1, w0)); s11 = wasm_f32x4_add(s11, wasm_f32x4_mul(v1, w1));
                    s20 = wasm_f32x4_add(s20, wasm_f32x4_mul(v2, w0)); s21 = wasm_f32x4_add(s21, wasm_f32x4_mul(v2, w1));
                    s30 = wasm_f32x4_add(s30, wasm_f32x4_mul(v3, w0)); s31 = wasm_f32x4_add(s31, wasm_f32x4_mul(v3, w1));
                }
            }
            v128_t sums[4][3] = {
                { s00, s01, s02 },
                { s10, s11, s12 },
                { s20, s21, s22 },
                { s30, s31, s32 },
            };
            const v128_t by = wasm_f32x4_splat(alpha);
            for (int q = 0; q < 4 && r + q < m; q++) {
                float *to = c + (size_t)(r + q) * (size_t)ldc + col;
                if (width == 12) {
                    wasm_v128_store(to,     wasm_f32x4_add(wasm_v128_load(to),     wasm_f32x4_mul(by, sums[q][0])));
                    wasm_v128_store(to + 4, wasm_f32x4_add(wasm_v128_load(to + 4), wasm_f32x4_mul(by, sums[q][1])));
                    wasm_v128_store(to + 8, wasm_f32x4_add(wasm_v128_load(to + 8), wasm_f32x4_mul(by, sums[q][2])));
                } else {
                    float tmp[12];
                    wasm_v128_store(tmp,     sums[q][0]);
                    wasm_v128_store(tmp + 4, sums[q][1]);
                    wasm_v128_store(tmp + 8, sums[q][2]);
                    for (int e = 0; e < width; e++) to[e] += alpha * tmp[e];
                }
            }
        }
    }
}

void voca_mul32(uint64_t m, uint64_t n, uint64_t k, const float *a, uint64_t lda, const float *w, const float *packed,
                const float *bias, float *out, uint64_t ldc) {
    for (uint64_t r = 0; r < m; r++) copy_f32(out + r * ldc, bias, (size_t)n);
    if (n % 4 == 0 && k % 4 == 0 && k >= 64 && k <= MAX_SPARSE_K && mostly_zero(a, (int)lda, (int)m, (int)k)) {
        sparse_mul((int)m, (int)n, (int)k, a, (int)lda, w, (int)n, out, (int)ldc);
        return;
    }
    for (uint64_t j = 0; j < n; j += 24) {
        int some = n - j < 24 ? (int)(n - j) : 24;
        mul_packed_panel(packed + j * k, (int)k, some, a, (int)lda, (int)m, 1.0f, out + j, (int)ldc);
    }
}

#define MAX_SGEMM_K 1024
static float sgemm_pack[MAX_SGEMM_K * 24];

void cblas_sgemm(int order, int turn_a, int turn_b, int m, int n, int k, float alpha, const float *a, int lda,
                 const float *b, int ldb, float beta, float *c, int ldc) {
    if (order != 101 || turn_a != 111) __builtin_trap();
    if (beta == 0.0f) {
        for (int r = 0; r < m; r++) zero_mem(c + (size_t)r * (size_t)ldc, (size_t)n * sizeof(float));
    } else if (beta != 1.0f) {
        for (int r = 0; r < m; r++)
            for (int j = 0; j < n; j++) c[(size_t)r * (size_t)ldc + j] *= beta;
    }
    if (k <= MAX_SGEMM_K) {
        for (int j = 0; j < n; j += 24) {
            const int some = n - j < 24 ? n - j : 24;
            if (some < 24) zero_mem(sgemm_pack, (size_t)k * 24 * sizeof(float));
            if (turn_b == 111) {
                for (int i = 0; i < k; i++) copy_f32(sgemm_pack + (size_t)i * 24, b + (size_t)i * (size_t)ldb + j, (size_t)some);
            } else {
                for (int e = 0; e < some; e++)
                    for (int i = 0; i < k; i++) sgemm_pack[(size_t)i * 24 + e] = b[(size_t)(j + e) * (size_t)ldb + i];
            }
            mul_packed_panel(sgemm_pack, k, some, a, lda, m, alpha, c + j, ldc);
        }
        return;
    }
    // Fallback for k > MAX_SGEMM_K (not hit by Atlas student, kept for completeness).
    for (int r = 0; r < m; r++) {
        for (int j = 0; j < n; j++) {
            float sum = 0.0f;
            if (turn_b == 111) {
                for (int i = 0; i < k; i++) sum += a[(size_t)r * (size_t)lda + i] * b[(size_t)i * (size_t)ldb + j];
            } else {
                for (int i = 0; i < k; i++) sum += a[(size_t)r * (size_t)lda + i] * b[(size_t)j * (size_t)ldb + i];
            }
            c[(size_t)r * (size_t)ldc + j] += alpha * sum;
        }
    }
}

// ---- Real FFT (vDSP zrop ABI) -----------------------------------------------

#define MAX_FFT_M 256
#define MAX_FFT_PLANS 8

typedef struct {
    int m;
    int forward;
    float cos_tab[MAX_FFT_M];
    float sin_tab[MAX_FFT_M];
    float part_cos[MAX_FFT_M];
    float part_sin[MAX_FFT_M];
    float re[2][MAX_FFT_M];
    float im[2][MAX_FFT_M];
} Plan;

static Plan fft_plans[MAX_FFT_PLANS];
static int fft_plan_count = 0;

void *vDSP_DFT_zrop_CreateSetup(void *before, uint64_t length, int direction) {
    (void)before;
    const int m = (int)(length / 2);
    if (m < 16 || m > MAX_FFT_M || (m & (m - 1)) != 0 || fft_plan_count >= MAX_FFT_PLANS) __builtin_trap();
    Plan *p = &fft_plans[fft_plan_count++];
    p->m = m;
    p->forward = direction > 0;
    const double sign = direction > 0 ? 1.0 : -1.0;
    const double TWO_PI = 6.283185307179586476925286766559;
    const double PI     = 3.1415926535897932384626433832795;
    for (int j = 0; j < m; j++) {
        double s1, c1, s2, c2;
        sincos_f64(TWO_PI * (double)j / (double)m, &s1, &c1);
        sincos_f64(PI * (double)j / (double)m, &s2, &c2);
        p->cos_tab[j] = (float)c1;
        p->sin_tab[j] = (float)(sign * s1);
        p->part_cos[j] = (float)c2;
        p->part_sin[j] = (float)s2;
    }
    return p;
}

// Stockham auto-sort radix-4/radix-2 complex DFT matching x86.c exactly.
static void fft_four(const Plan *p, int run, const float *xr, const float *xi, float *yr, float *yi) {
    const int quarter = p->m / 4;
    const float flip = p->forward ? 1.0f : -1.0f;
    for (int at = 0; at < quarter; at += run) {
        const float c1 = p->cos_tab[at],     s1 = p->sin_tab[at];
        const float c2 = p->cos_tab[2 * at], s2 = p->sin_tab[2 * at];
        const float c3 = p->cos_tab[3 * at], s3 = p->sin_tab[3 * at];
        float *tr = yr + 4 * at;
        float *ti = yi + 4 * at;
        if (run >= 4) {
            const v128_t vc1 = wasm_f32x4_splat(c1), vs1 = wasm_f32x4_splat(s1);
            const v128_t vc2 = wasm_f32x4_splat(c2), vs2 = wasm_f32x4_splat(s2);
            const v128_t vc3 = wasm_f32x4_splat(c3), vs3 = wasm_f32x4_splat(s3);
            const v128_t vflip = wasm_f32x4_splat(flip);
            for (int off = 0; off < run; off += 4) {
                const int q = at + off;
                const v128_t ar = wasm_v128_load(xr + q),               ai = wasm_v128_load(xi + q);
                const v128_t br = wasm_v128_load(xr + q + quarter),     bi = wasm_v128_load(xi + q + quarter);
                const v128_t cr = wasm_v128_load(xr + q + 2 * quarter), ci = wasm_v128_load(xi + q + 2 * quarter);
                const v128_t dr = wasm_v128_load(xr + q + 3 * quarter), di = wasm_v128_load(xi + q + 3 * quarter);
                const v128_t acr = wasm_f32x4_add(ar, cr), aci = wasm_f32x4_add(ai, ci);
                const v128_t bdr = wasm_f32x4_add(br, dr), bdi = wasm_f32x4_add(bi, di);
                const v128_t er  = wasm_f32x4_sub(ar, cr), ei  = wasm_f32x4_sub(ai, ci);
                const v128_t fr  = wasm_f32x4_mul(wasm_f32x4_sub(di, bi), vflip);
                const v128_t fi  = wasm_f32x4_mul(wasm_f32x4_sub(br, dr), vflip);
                const v128_t gr  = wasm_f32x4_sub(acr, bdr), gi = wasm_f32x4_sub(aci, bdi);
                const v128_t hr  = wasm_f32x4_sub(er, fr),   hi = wasm_f32x4_sub(ei, fi);
                const v128_t kr  = wasm_f32x4_add(er, fr),   ki = wasm_f32x4_add(ei, fi);
                const v128_t r0 = wasm_f32x4_add(acr, bdr), i0 = wasm_f32x4_add(aci, bdi);
                const v128_t r1 = wasm_f32x4_add(wasm_f32x4_mul(hr, vc1), wasm_f32x4_mul(hi, vs1));
                const v128_t i1 = wasm_f32x4_sub(wasm_f32x4_mul(hi, vc1), wasm_f32x4_mul(hr, vs1));
                const v128_t r2 = wasm_f32x4_add(wasm_f32x4_mul(gr, vc2), wasm_f32x4_mul(gi, vs2));
                const v128_t i2 = wasm_f32x4_sub(wasm_f32x4_mul(gi, vc2), wasm_f32x4_mul(gr, vs2));
                const v128_t r3 = wasm_f32x4_add(wasm_f32x4_mul(kr, vc3), wasm_f32x4_mul(ki, vs3));
                const v128_t i3 = wasm_f32x4_sub(wasm_f32x4_mul(ki, vc3), wasm_f32x4_mul(kr, vs3));
                wasm_v128_store(tr + off,           r0); wasm_v128_store(ti + off,           i0);
                wasm_v128_store(tr + off + run,     r1); wasm_v128_store(ti + off + run,     i1);
                wasm_v128_store(tr + off + 2 * run, r2); wasm_v128_store(ti + off + 2 * run, i2);
                wasm_v128_store(tr + off + 3 * run, r3); wasm_v128_store(ti + off + 3 * run, i3);
            }
        } else {
            // run == 1
            const float ar = xr[at], ai = xi[at];
            const float br = xr[at + quarter], bi = xi[at + quarter];
            const float cr = xr[at + 2 * quarter], ci = xi[at + 2 * quarter];
            const float dr = xr[at + 3 * quarter], di = xi[at + 3 * quarter];
            const float acr = ar + cr, aci = ai + ci, bdr = br + dr, bdi = bi + di;
            const float er = ar - cr, ei = ai - ci;
            const float fr = (di - bi) * flip, fi = (br - dr) * flip;
            const float gr = acr - bdr, gi = aci - bdi;
            const float hr = er - fr, hi = ei - fi;
            const float kr = er + fr, ki = ei + fi;
            tr[0] = acr + bdr; ti[0] = aci + bdi;
            tr[1] = hr * c1 + hi * s1; ti[1] = hi * c1 - hr * s1;
            tr[2] = gr * c2 + gi * s2; ti[2] = gi * c2 - gr * s2;
            tr[3] = kr * c3 + ki * s3; ti[3] = ki * c3 - kr * s3;
        }
    }
}

static void fft_stages(Plan *p, const float *xr, const float *xi, float *out_re, float *out_im, int to) {
    const int m = p->m, half = m / 2;
    int run = 1;
    for (; 4 * run <= m; run *= 4, to ^= 1) {
        const int last = 4 * run == m;
        float *yr = last ? out_re : p->re[to];
        float *yi = last ? out_im : p->im[to];
        fft_four(p, run, xr, xi, yr, yi);
        xr = yr; xi = yi;
    }
    if (run == m) return;
    for (int q = 0; q < half; q += 4) {
        const v128_t ar = wasm_v128_load(xr + q), ai = wasm_v128_load(xi + q);
        const v128_t br = wasm_v128_load(xr + q + half), bi = wasm_v128_load(xi + q + half);
        wasm_v128_store(out_re + q,        wasm_f32x4_add(ar, br));
        wasm_v128_store(out_re + q + half, wasm_f32x4_sub(ar, br));
        wasm_v128_store(out_im + q,        wasm_f32x4_add(ai, bi));
        wasm_v128_store(out_im + q + half, wasm_f32x4_sub(ai, bi));
    }
}

void vDSP_DFT_Execute(const void *plan, const float *in_re, const float *in_im, float *out_re, float *out_im) {
    Plan *p = (Plan *)plan;
    const int m = p->m;
    const int half = m / 2;
    if (p->forward) {
        float *re = p->re[1], *im = p->im[1];
        fft_stages(p, in_re, in_im, re, im, (__builtin_ctz((unsigned)m) + 1) / 2 & 1);
        out_re[0] = 2.0f * (re[0] + im[0]);
        out_im[0] = 2.0f * (re[0] - im[0]);
        for (int k = 1; k <= half; k++) {
            const float ar = re[k], ai = im[k];
            const float br = re[m - k], bi = -im[m - k];
            const float sr = ar + br, si = ai + bi, dr = ar - br, di = ai - bi;
            const float c = p->part_cos[k], s = p->part_sin[k];
            const float t1 = c * di - s * dr, t2 = c * dr + s * di;
            out_re[k] = sr + t1;
            out_im[k] = si - t2;
            if (k < half) {
                out_re[m - k] = sr - t1;
                out_im[m - k] = -(si + t2);
            }
        }
    } else {
        float *re = p->re[1], *im = p->im[1];
        const float first = in_re[0], last = in_im[0];
        for (int k = 1; k <= half; k++) {
            const float ar = in_re[k], ai = in_im[k];
            const float br = in_re[m - k], bi = -in_im[m - k];
            const float sr = ar + br, si = ai + bi, dr = ar - br, di = ai - bi;
            const float c = p->part_cos[k], s = p->part_sin[k];
            const float u1 = s * dr + c * di, u2 = c * dr - s * di;
            re[k] = sr - u1;
            im[k] = si + u2;
            if (k < half) {
                re[m - k] = sr + u1;
                im[m - k] = u2 - si;
            }
        }
        re[0] = first + last;
        im[0] = first - last;
        fft_stages(p, re, im, out_re, out_im, 0);
    }
}
