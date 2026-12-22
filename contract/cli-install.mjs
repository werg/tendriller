// The standalone `tendril` binary: where a release keeps it, and the install scripts a service serves for it.
// Each platform's binary is a release asset (role `sea-<platform>`, `tendriller-sea-<platform>-<version>.tgz`, holding the
// executable and its notices) listed in the release's SHA256SUMS. The scripts download that asset from the release the
// service was built from, refuse it unless its SHA-256 equals the SHA256SUMS entry, and install the executable.

/** Platform → executable inside its asset. Must equal scripts/sea-node-pin.mjs SEA_PLATFORMS (scripts/test/cli-install.test.mjs). */
export const CLI_PLATFORMS = Object.freeze({
  'linux-x64': 'tendril-linux-x64',
  'linux-arm64': 'tendril-linux-arm64',
  'darwin-x64': 'tendril-darwin-x64',
  'darwin-arm64': 'tendril-darwin-arm64',
  'win32-x64': 'tendril-win32-x64.exe',
});

/** The release asset of one platform's binary. @param {string} version @param {string} platform */
export const cliAssetFile = (version, platform) => `tendriller-sea-${platform}-${version}.tgz`;

/** @typedef {{ readonly releaseBase: string, readonly version: string }} CliReleaseOptions */

/**
 * The binaries of one release: SHA256SUMS and each platform's asset URL.
 * @param {CliReleaseOptions} options
 * @returns {{ version: string, checksums: string, assets: Record<string, string>, executables: Record<string, string> }}
 */
export function cliRelease({ releaseBase, version }) {
  const base = String(releaseBase).replace(/\/+$/u, '');
  return {
    version,
    checksums: `${base}/SHA256SUMS`,
    assets: Object.fromEntries(Object.keys(CLI_PLATFORMS).map(platform => [platform, `${base}/${cliAssetFile(version, platform)}`])),
    executables: { ...CLI_PLATFORMS },
  };
}

/** The one copy-paste install command per OS, for the service at `origin`. @param {string} origin */
export function cliInstallCommands(origin) {
  const at = new URL(origin).origin;
  return {
    macos: `curl -fsSL ${at}/install.sh | sh`,
    linux: `curl -fsSL ${at}/install.sh | sh`,
    windows: `powershell -ExecutionPolicy Bypass -c "irm ${at}/install.ps1 | iex"`,
  };
}

/** @param {string} value */
const quote = value => `'${String(value).replaceAll("'", `'"'"'`)}'`;
/** @param {string} value */
const psQuote = value => `'${String(value).replaceAll("'", "''")}'`;

/** POSIX sh installer (Linux and macOS): `curl -fsSL <origin>/install.sh | sh`. TENDRIL_INSTALL_DIR overrides ~/.local/bin. @param {CliReleaseOptions & { readonly origin: string }} options */
export function cliInstallShell({ releaseBase, version, origin }) {
  const posix = Object.entries(CLI_PLATFORMS).filter(([platform]) => !platform.startsWith('win32')).map(([platform]) => platform);
  return `#!/bin/sh
# Install the standalone tendril CLI ${version} for this service (${new URL(origin).origin}), verified against the release's SHA256SUMS.
#   curl -fsSL ${new URL(origin).origin}/install.sh | sh
# Installs tendril (and git-remote-tendril, a link to it) into \${TENDRIL_INSTALL_DIR:-$HOME/.local/bin}.
# For updates, pin the trusted release log and run \`tendril upgrade --check\` before \`tendril upgrade\`.
# The binary includes Node and runs without npm or node_modules.
set -eu
release=${quote(String(releaseBase).replace(/\/+$/u, ''))}
version=${quote(version)}
fail() { printf 'tendril install: %s\\n' "$1" >&2; exit 1; }
case "$(uname -s)" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  *) fail "no tendril binary for $(uname -s); on Windows run: powershell -ExecutionPolicy Bypass -c \\"irm ${new URL(origin).origin}/install.ps1 | iex\\"" ;;
esac
case "$(uname -m)" in
  x86_64|amd64) arch=x64 ;;
  arm64|aarch64) arch=arm64 ;;
  *) fail "no tendril binary for the $(uname -m) CPU" ;;
esac
platform="$os-$arch"
case "$platform" in
  ${posix.join('|')}) ;;
  *) fail "no tendril binary for $platform" ;;
esac
file="tendriller-sea-$platform-$version.tgz"
executable="tendril-$platform"
if command -v curl >/dev/null 2>&1; then fetch() { curl -fsSL --proto '=https,http' "$1" -o "$2"; }
elif command -v wget >/dev/null 2>&1; then fetch() { wget -q "$1" -O "$2"; }
else fail "needs curl or wget to download the binary"; fi
if command -v sha256sum >/dev/null 2>&1; then digest() { sha256sum "$1" | cut -d ' ' -f 1; }
elif command -v shasum >/dev/null 2>&1; then digest() { shasum -a 256 "$1" | cut -d ' ' -f 1; }
else fail "needs sha256sum or shasum to verify the download"; fi
tmp=$(mktemp -d "\${TMPDIR:-/tmp}/tendril.XXXXXX" 2>/dev/null || mktemp -d 2>/dev/null || mktemp -d -t tendril)
trap 'rm -rf "$tmp"' EXIT INT TERM
fetch "$release/SHA256SUMS" "$tmp/SHA256SUMS" || fail "could not download $release/SHA256SUMS"
expected=$(awk -v f="$file" '$2 == f || $2 == "*" f { print $1; exit }' "$tmp/SHA256SUMS")
[ -n "$expected" ] || fail "the release's SHA256SUMS lists no $file"
fetch "$release/$file" "$tmp/$file" || fail "could not download $release/$file"
actual=$(digest "$tmp/$file")
[ "$actual" = "$expected" ] || fail "$file has SHA-256 $actual, but SHA256SUMS lists $expected; nothing was installed"
tar -xzf "$tmp/$file" -C "$tmp" "$executable" || fail "$file holds no $executable"
dir="\${TENDRIL_INSTALL_DIR:-$HOME/.local/bin}"
mkdir -p "$dir"
cp "$tmp/$executable" "$dir/.tendril.$$"
chmod 755 "$dir/.tendril.$$"
mv -f "$dir/.tendril.$$" "$dir/tendril"
ln -sf tendril "$dir/git-remote-tendril"
"$dir/tendril" --version >/dev/null || fail "the installed $dir/tendril does not run"
printf 'Installed tendril %s (SHA-256 verified) as %s/tendril\\n' "$version" "$dir"
case ":$PATH:" in
  *":$dir:"*) ;;
  *) printf 'Add it to your PATH, for example: export PATH="%s:$PATH"\\n' "$dir" ;;
esac
found=$(command -v tendril 2>/dev/null || true)
case "$found" in
  ''|"$dir/tendril") ;;
  *) printf 'Warning: "tendril" in this shell still runs %s, which comes before %s on your PATH. An npm copy there needs its own Node 24+; take that directory off your PATH, or put %s first.\\n' "$found" "$dir" "$dir" >&2 ;;
esac
`;
}

/** PowerShell installer (Windows x64): `powershell -ExecutionPolicy Bypass -c "irm <origin>/install.ps1 | iex"`. @param {CliReleaseOptions & { readonly origin: string }} options */
export function cliInstallPowerShell({ releaseBase, version, origin }) {
  const file = cliAssetFile(version, 'win32-x64'), executable = CLI_PLATFORMS['win32-x64'];
  return `# Install the standalone tendril CLI ${version} for this service (${new URL(origin).origin}), verified against the release's SHA256SUMS.
#   powershell -ExecutionPolicy Bypass -c "irm ${new URL(origin).origin}/install.ps1 | iex"
# Installs tendril.exe into $env:TENDRIL_INSTALL_DIR (default %LOCALAPPDATA%\\Programs\\tendril) and adds it to the user PATH.
# For updates, pin the trusted release log and run \`tendril upgrade --check\` before \`tendril upgrade\`.
# The binary includes Node and runs without npm or node_modules.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$release = ${psQuote(String(releaseBase).replace(/\/+$/u, ''))}
$version = ${psQuote(version)}
$file = ${psQuote(file)}
$executable = ${psQuote(executable)}
if (-not [Environment]::Is64BitOperatingSystem -or $env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { throw 'tendril install: the Windows binary is for x64 only' }
$tmp = Join-Path ([IO.Path]::GetTempPath()) ('tendril-' + [Guid]::NewGuid())
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
  Invoke-WebRequest -UseBasicParsing -Uri "$release/SHA256SUMS" -OutFile (Join-Path $tmp 'SHA256SUMS')
  $expected = $null
  foreach ($line in Get-Content (Join-Path $tmp 'SHA256SUMS')) {
    $parts = $line.Trim() -split '\\s+'
    if ($parts.Count -ge 2 -and ($parts[1] -eq $file -or $parts[1] -eq "*$file")) { $expected = $parts[0].ToLowerInvariant(); break }
  }
  if (-not $expected) { throw "tendril install: the release's SHA256SUMS lists no $file" }
  $archive = Join-Path $tmp $file
  Invoke-WebRequest -UseBasicParsing -Uri "$release/$file" -OutFile $archive
  $actual = (Get-FileHash -Algorithm SHA256 -Path $archive).Hash.ToLowerInvariant()
  if ($actual -ne $expected) { throw "tendril install: $file has SHA-256 $actual, but SHA256SUMS lists $expected; nothing was installed" }
  tar.exe -xzf $archive -C $tmp $executable
  if ($LASTEXITCODE -ne 0) { throw "tendril install: $file holds no $executable" }
  $dir = if ($env:TENDRIL_INSTALL_DIR) { $env:TENDRIL_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'Programs\\tendril' }
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $target = Join-Path $dir 'tendril.exe'
  # A running tendril.exe can be renamed but not overwritten.
  if (Test-Path $target) { Remove-Item -Force "$target.old" -ErrorAction SilentlyContinue; Move-Item -Force $target "$target.old" }
  Copy-Item (Join-Path $tmp $executable) $target
  & $target --version | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "tendril install: the installed $target does not run" }
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (-not (($userPath -split ';') -contains $dir)) {
    [Environment]::SetEnvironmentVariable('Path', (@($userPath, $dir) | Where-Object { $_ }) -join ';', 'User')
    Write-Output "Added $dir to your user PATH; open a new terminal to use tendril."
  }
  Write-Output "Installed tendril $version (SHA-256 verified) as $target"
  $found = Get-Command tendril -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($found -and $found.Source -and $found.Source -ne $target) {
    Write-Warning "tendril in this shell still runs $($found.Source), which comes before $dir on your PATH. An npm copy there needs its own Node 24+; take that directory off your PATH, or put $dir first."
  }
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
`;
}
