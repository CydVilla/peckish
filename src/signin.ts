/**
 * Sign-in assist: launch `dd-cli login` for the user and poll until the
 * stored token works, instead of telling them to go run it themselves.
 *
 * `dd-cli login` opens the DoorDash sign-in flow in the user's browser and
 * exits once the token is stored — the same pattern the Mac app's onboarding
 * uses. One login child at a time; polling probes with a read-only command.
 *
 * A browserless host (Linux container, VM, cloud sandbox) has no such flow to
 * launch, so the assist refuses instead of spawning a child that can never
 * succeed, and hands back the DD_CLI_ACCESS_TOKEN instructions.
 */
import { spawn } from "node:child_process";
import { ddCliAtLeast, ddJson, DdCliError, resolveDdCliPath } from "./ddcli.js";
import { canBrowserSignin, renewHint, signinHint } from "./platform.js";

/** Matches the message ddcli.ts attaches to missing/expired-credential failures. */
export function isAuthError(err: unknown): boolean {
  return err instanceof DdCliError && /sign-in is missing or expired/i.test(err.message);
}

/** `dd-cli auth status` (0.2.6): local state only, no network call. */
export interface AuthStatus {
  source?: string;
  expires_at?: string;
  expired?: boolean | string;
  has_refresh_token?: boolean;
}

/** An exported token lasts about 72 hours, so a day is fair notice. */
const EXPIRY_NOTICE_MS = 24 * 60 * 60 * 1000;

/**
 * A warning when the sign-in will stop working soon and nothing will renew it.
 *
 * A desktop sign-in carries a refresh token and renews itself; its expires_at is
 * only the current ~3-day access token, and dd-cli doesn't say when renewal
 * itself ends. Warning on that date would cry wolf, so those are left alone and
 * a rejected one is reported when DoorDash rejects it.
 */
export function expiryWarning(status: AuthStatus, now = Date.now()): string | null {
  if (status.has_refresh_token === true) return null;
  const at = Date.parse(String(status.expires_at ?? ""));
  if (Number.isNaN(at) || at - now > EXPIRY_NOTICE_MS) return null;
  const hint = renewHint(status.source);
  if (at <= now) return `The DoorDash sign-in has expired. ${hint}`;
  const minutes = Math.floor((at - now) / 60_000);
  const left =
    minutes >= 120
      ? `about ${Math.floor(minutes / 60)} hours`
      : `${Math.max(1, minutes)} minute${minutes > 1 ? "s" : ""}`;
  return `The DoorDash sign-in expires in ${left} and won't renew itself. ${hint}`;
}

/** Best-effort: never throws, and says nothing when it can't tell. */
export async function signinWarning(): Promise<string | null> {
  try {
    if (!(await ddCliAtLeast("0.2.6"))) return null;
    return expiryWarning((await ddJson(["auth", "status"])) as AuthStatus);
  } catch {
    // A missing or rejected sign-in fails the next real call, which says so.
    return null;
  }
}

let loginChild: ReturnType<typeof spawn> | null = null;

export function loginInProgress(): boolean {
  return loginChild !== null;
}

export interface LoginLaunch {
  /** False when this environment can't run a browser sign-in at all. */
  started: boolean;
  /** Why not, and what to do instead — safe to show the user or the model. */
  reason?: string;
}

/**
 * Spawn `dd-cli login` (no-op if one is already running). The child owns the
 * browser flow; we never read its output — success is observed by probing.
 */
export function launchLogin(): LoginLaunch {
  if (loginChild) return { started: true };
  if (!canBrowserSignin()) return { started: false, reason: signinHint() };
  const child = spawn(resolveDdCliPath(), ["login"], { stdio: "ignore" });
  loginChild = child;
  child.on("exit", () => {
    if (loginChild === child) loginChild = null;
  });
  child.on("error", () => {
    if (loginChild === child) loginChild = null;
  });
  child.unref();
  return { started: true };
}

/** One read-only auth check. True = signed in; false = auth still missing. */
export async function probeSignin(): Promise<boolean> {
  try {
    await ddJson(["address", "list"]);
    return true;
  } catch (err) {
    if (isAuthError(err)) return false;
    throw err;
  }
}

export interface WaitResult {
  signedIn: boolean;
  /** Set when polling stopped on a non-auth failure (e.g. binary vanished). */
  error?: string;
}

/**
 * Poll until sign-in works, the deadline passes, or a non-auth error appears.
 * `onTick` fires after each unsuccessful probe (progress dots, UI pings).
 */
export async function waitForSignin(opts: {
  timeoutMs?: number;
  intervalMs?: number;
  onTick?: () => void;
}): Promise<WaitResult> {
  const deadline = Date.now() + (opts.timeoutMs ?? 180_000);
  const interval = opts.intervalMs ?? 3_000;
  for (;;) {
    try {
      if (await probeSignin()) return { signedIn: true };
    } catch (err) {
      return { signedIn: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (Date.now() >= deadline) return { signedIn: false };
    opts.onTick?.();
    await new Promise((r) => setTimeout(r, interval));
  }
}
