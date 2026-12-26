import { describe, expect, it } from "vitest";
import { emojiIconSvg, injectRuntime } from "../src/inject";
import { resolveType } from "../src/mime";
import { normalizeFilePath } from "../src/urls";

describe("helpers", () => {
  it("content types", () => {
    expect(resolveType("a.html", null)).toBe("text/html; charset=utf-8");
    expect(resolveType("a.html", "text/plain;charset=UTF-8")).toBe("text/html; charset=utf-8");
    expect(resolveType("a.css", "application/x-www-form-urlencoded")).toBe("text/css; charset=utf-8");
    expect(resolveType("notes", "text/plain")).toBe("text/plain; charset=utf-8");
    expect(resolveType("a.bin", null)).toBe("application/octet-stream");
    expect(resolveType("a.png", "image/webp")).toBe("image/webp");
  });

  it("file paths", () => {
    expect(normalizeFilePath("/a/b.js")).toBe("a/b.js");
    for (const bad of ["", "a/", "../x", "a//b", "_tendril/x", "a/./b"]) expect(normalizeFilePath(bad), bad).toBeNull();
  });

  it("escapes SVG text even when called with unvalidated input", () => {
    const svg = emojiIconSvg('</text><script>alert(1)</script>&"');
    expect(svg).toContain('&lt;/text&gt;&lt;script&gt;alert(1)&lt;/script&gt;&amp;&quot;');
    expect(svg).not.toContain("<script>");
    expect((svg.match(/<\/text>/g) || []).length).toBe(1);
  });

  it("injection escapes the config", () => {
    const html = injectRuntime("<HEAD data-x='1'>t</HEAD>", { id: "x", base: "/b/", version: 1, documentPath: null, application: { id: "12".repeat(32) }, features: { shared_by: "</script>", speech: { model: "whistle", url: "x", sha256: "x", engine: {script:"engine.js",script_sha256:"x",wasm:"engine.wasm",wasm_sha256:"x"} } } });
    expect(html).toContain(`<HEAD data-x='1'><base href="/b/">`);
    expect(html).toContain('<link rel="manifest" href="/b/_tendril/manifest.webmanifest" crossorigin="use-credentials">');
    expect(html).not.toContain('"</script>"');
    expect(html).toContain("\\u003c/script\\u003e");
  });

  it("puts the removal gate right after the deferred runtime tag, ahead of every page script", () => {
    const html = injectRuntime('<html><head><script type="module" src="app.mjs"></script></head><body></body></html>', { id: "x", base: "/b/", version: 0,
      documentPath: null, application: { id: "12".repeat(32) }, features: { speech: null, shared_by: "owner" } });
    const runtime = html.indexOf('tendril.js"></script>'), gate = html.indexOf('tendril:local-removed'), page = html.indexOf('src="app.mjs"');
    expect(runtime).toBeGreaterThan(0);
    expect(gate).toBeGreaterThan(runtime);
    expect(page).toBeGreaterThan(gate);
    expect(html).toContain("document.write('<plaintext hidden data-tendril-held>')");
  });

  it("keeps a published page's own web-app manifest", () => {
    const cfg: Parameters<typeof injectRuntime>[1] = { id: "x", base: "/b/", version: 1, documentPath: null, application: { id: "12".repeat(32) }, features: { speech: null, shared_by: "owner" } };
    const html = injectRuntime('<head><link rel="icon manifest" href="/b/my-app.webmanifest"></head><body></body>', cfg);
    expect(html).toContain('href="/b/my-app.webmanifest"');
    expect(html).not.toContain('_tendril/manifest.webmanifest');
    expect((html.match(/rel="icon manifest"/g) || []).length).toBe(1);
  });

  it("leaves an authored manifest's icon, name and theme in charge while filling a missing viewport", () => {
    const authored = '<link rel="manifest" href="./my-app.webmanifest" crossorigin="use-credentials">';
    for (const icon of ["https://example.test/host.png", "🌱"]) {
      const html = injectRuntime(`<head>${authored}</head><body></body>`, { id: "x", base: "/b/", version: 0,
        documentPath: null, application: { id: "12".repeat(32) }, features: { speech: null, shared_by: "owner" },
        branding: { name: "Host name", shortName: "Host", themeColor: "#102030", icon } });
      expect(html).toContain(authored);
      expect(html).not.toContain('_tendril/manifest.webmanifest');
      expect(html).not.toContain('rel="icon"');
      expect(html).not.toContain('apple-touch-icon');
      expect(html).not.toContain('apple-mobile-web-app-title');
      expect(html).not.toContain('name="theme-color"');
      expect(html).toContain('<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">');
    }
  });

  it("escapes configured favicon URLs in injected attributes", () => {
    const html = injectRuntime('<head></head>', { id: "x", base: "/b/", version: 0, documentPath: null,
      application: { id: "12".repeat(32) }, features: { speech: null, shared_by: "owner" },
      branding: { name: "Page", icon: 'https://example.test/icon.svg?a=1&label="<script>"' } });
    expect(html).toContain('href="https://example.test/icon.svg?a=1&amp;label=&quot;&lt;script');
    expect(html).not.toContain('label="<script>"');
  });

  it("preserves an authored favicon when a URL or emoji icon is configured", () => {
    const authored = '<link rel="shortcut icon" href="./own.ico">';
    for (const icon of ["https://example.test/host.svg", "🌱"]) {
      const html = injectRuntime(`<head>${authored}</head>`, { id: "x", base: "/b/", version: 0, documentPath: null,
        application: { id: "12".repeat(32) }, features: { speech: null, shared_by: "owner" },
        branding: { name: "Page", icon } });
      expect(html).toContain(authored);
      expect(html).not.toContain('rel="icon"');
      expect(html).not.toContain('_tendril/icon.svg');
      expect(html).not.toContain('https://example.test/host.svg');
      expect(html).toContain('_tendril/manifest.webmanifest');
    }
  });

});
