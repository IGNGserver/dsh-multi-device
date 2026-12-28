import type { DeviceConfig, DeviceId, SshTransportConfig } from '../contract.ts';
export interface StoredDeviceSecret {
    readonly deviceId: DeviceId;
    /** Cookie name=value pair, e.g. `dsh-auth-xxx=v1.yyy.zzz` */
    readonly cookie?: string;
    /** Authority the cookie was signed for, e.g. `127.0.0.1:3080` */
    readonly cookieAuthority?: string;
    /** Raw 32-byte base64url HMAC secret from remote `.credentials.yaml` if bootstrapped via SSH */
    readonly signingSecret?: string;
    readonly bearerToken?: string;
    /** Launch URL/token or explicit cookie/bearer credential entered by the user. */
    readonly authCredential?: string;
    /** Monotonic version of the user-supplied credential; absent in legacy records. */
    readonly credentialVersion?: number;
    /** SHA-256 binding of transport target, auth policy and credential version/value. */
    readonly cacheBinding?: string;
    /** Passphrase for an encrypted local SSH private key. */
    readonly sshPassphrase?: string;
    readonly updatedAt: number;
}
export interface VerifiedAuthCacheEntry {
    readonly cookie?: string;
    readonly cookieAuthority?: string;
    readonly bearerToken?: string;
}
/** Compute the exact DSH 0.2 cookie name for an HTTP Host authority (`127.0.0.1:3080`). */
export declare function dshCookieName(authority: string): string;
/**
 * Mint a valid DSH 0.2 browser-session cookie for `authority` using the 32-byte base64url
 * `client-connection/browser-session` signing secret.
 */
export declare function mintDshBrowserCookie(authority: string, base64UrlSecret: string, now?: number, ttlMs?: number): string | undefined;
/**
 * Extract the `token` query parameter from a full launch URL (`http://127.0.0.1:3080/?token=abc`)
 * or return the trimmed string if it is already a bare token.
 */
export declare function extractLaunchToken(credential: string): string;
/**
 * Parse the `client-connection/browser-session` base64url secret out of `.credentials.yaml` text.
 */
export declare function parseSigningSecretFromCredentialsYaml(yamlText: string): string | undefined;
/**
 * Determine the remote HTTP `Host` authority the remote DSH server expects.
 * When accessed via an SSH tunnel, the remote server sees `127.0.0.1:<remotePort>`.
 * When accessed directly, it sees the URL's `host` (`hostname:port`).
 */
export declare function resolveRemoteAuthority(device: DeviceConfig): string;
/**
 * Authority used inside a DSH browser-session cookie. DSH 0.2 hashes the
 * normalized request authority into the cookie name and signs it into the
 * payload. Plain HTTP cookies use `host:port`; TLS listeners use `origin`
 * (`https://host:port`).
 */
export declare function resolveRemoteCookieAuthority(device: DeviceConfig): string;
/** HTTP scheme used when constructing the remote `Origin` header. */
export declare function resolveRemoteScheme(device: DeviceConfig): 'http' | 'https';
/**
 * Convert a remote DSH home (`~/.dsh`, `/home/x/.dsh`, `C:\Users\x\.dsh`) into a
 * PowerShell path expression. `~` becomes `$env:USERPROFILE`; absolute Windows
 * paths are embedded as a literal.
 */
export declare function remoteCredentialsPathForPowerShell(dshHome: string): string;
/**
 * Build the POSIX command that reads the remote credentials file.
 *
 * `~` must never be single-quoted: `cat '~/.dsh'/...` looks for a literal
 * directory named `~` and always fails. Default homes are therefore built from
 * `$HOME` inside double quotes; absolute paths keep strict single-quote
 * escaping.
 */
export declare function buildRemoteCredentialsCatCommand(dshHome: string): string;
/**
 * Read `$DSH_HOME/.credentials.yaml` over SSH from POSIX and Windows remotes.
 *
 * The POSIX command runs first. On Windows the default `cmd.exe` rejects
 * `cat`/`2>/dev/null`, so a PowerShell fallback reads the same file under
 * `%USERPROFILE%` before giving up. Failures include both attempts so the UI
 * can explain what actually went wrong.
 */
export declare function readRemoteCredentials(transport: SshTransportConfig, dshHome: string, signal?: AbortSignal): Promise<{
    ok: true;
    text: string;
} | {
    ok: false;
    error: string;
}>;
/**
 * Manages persisted authentication state and headers for all configured devices.
 */
export declare class DeviceAuthManager {
    private readonly secretsFilePath?;
    private readonly secrets;
    private readonly storage;
    constructor(secretsFilePath?: string | undefined);
    load(): void;
    private save;
    /** Preflight for multi-file registry mutations; write still performs locked CAS. */
    assertWritable(): void;
    /** A failed save must not leave credentials active only in this Host's memory. */
    private persistEntry;
    removeDevice(deviceId: DeviceId): void;
    /**
     * Drop cached cookies/bearer tokens after the remote rejected them, while
     * keeping the user-supplied credential and SSH passphrase for re-authentication.
     */
    invalidate(deviceId: DeviceId): void;
    /** Internal Host transaction snapshot; never serialize this record to Clients. */
    snapshotDevice(deviceId: DeviceId): StoredDeviceSecret | undefined;
    /** Best-effort durable rollback. A rejected setter that already rolled back needs no write. */
    restoreDevice(deviceId: DeviceId, snapshot: StoredDeviceSecret | undefined): void;
    /** Read the persisted secret record for a device (never exposed to the Client). */
    storedSecret(deviceId: DeviceId): StoredDeviceSecret | undefined;
    /** Persist or clear the explicit auth credential entered in the device form. */
    setAuthCredential(deviceId: DeviceId, credential: string | undefined): void;
    /**
     * Persist a passphrase for an encrypted local SSH key.
     * `undefined` and `''` mean "the form did not supply a new value" and keep
     * the stored passphrase. Callers that intend to clear it pass `null`.
     */
    setSshPassphrase(deviceId: DeviceId, passphrase: string | null | undefined): void;
    /** Export derived cookie/bearer material verified during a preflight connection test. */
    exportVerifiedAuth(deviceId: DeviceId): VerifiedAuthCacheEntry | undefined;
    /**
     * Seed preflight-verified derived authentication material onto a saved device
     * so saving immediately after a successful `testDeviceConnection` skips repeating
     * SSH `.credentials.yaml` bootstrap or token exchange.
     */
    importVerifiedAuth(device: DeviceConfig, verified: VerifiedAuthCacheEntry): void;
    /**
     * Build the HTTP headers (`Host`, `Origin`, `Cookie`, `Authorization`) needed to authenticate
     * against `device` over `effectiveBaseUrl`.
     */
    getAuthHeaders(device: DeviceConfig): Record<string, string>;
    /**
     * Ensure valid authentication credentials exist for `device` against `effectiveBaseUrl`.
     * Called before connecting or whenever a `401 Unauthorized` response is encountered.
     */
    ensureAuthenticated(device: DeviceConfig, effectiveBaseUrl: string, forceRefresh?: boolean, signal?: AbortSignal): Promise<{
        ok: true;
    } | {
        ok: false;
        error: string;
    }>;
    /**
     * Exchange a DSH launch token (`/?token=<launchToken>`) for a persistent `dsh-auth-*` cookie.
     */
    exchangeLaunchToken(deviceId: DeviceId, effectiveBaseUrl: string, authority: string, cookieAuthority: string, launchToken: string, cacheBinding?: string, rejectUnauthorized?: boolean, signal?: AbortSignal): Promise<{
        ok: true;
    } | {
        ok: false;
        error: string;
    }>;
}
