export declare const CLI_PLATFORMS: Readonly<Record<'linux-x64' | 'linux-arm64' | 'darwin-x64' | 'darwin-arm64' | 'win32-x64', string>>;
export declare function cliAssetFile(version: string, platform: string): string;
export declare function cliRelease(options: { releaseBase: string; version: string }): { version: string; checksums: string; assets: Record<string, string>; executables: Record<string, string> };
export declare function cliInstallCommands(origin: string): { macos: string; linux: string; windows: string };
export declare function cliInstallShell(options: { releaseBase: string; version: string; origin: string }): string;
export declare function cliInstallPowerShell(options: { releaseBase: string; version: string; origin: string }): string;
