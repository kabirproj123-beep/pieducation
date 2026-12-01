/**
 * Firestore access for the server (server only).
 *
 * Backed by `firestoreRest.ts` (Firestore's REST API over fetch) rather than
 * the firebase-admin SDK, whose Firestore client cannot run on Cloudflare
 * Workers. Reads service-account credentials from env. NEVER import this in a client
 * component — it holds privileged access.
 *
 * Deliberately lazy and nullable: the site must render (and take leads) before
 * the client has provisioned Firebase. Call `getAdminDb()` and handle `null`
 * rather than importing a Firestore instance at module scope, which would throw
 * at build time on a machine with no credentials.
 */
import "server-only";
import { Firestore } from "./firestoreRest";

let cached: Firestore | null | undefined;
let problem: string | null = null;

/**
 * Why there is no Firestore handle, in words fit for the admin login page:
 * names the missing variables (never their values). Null when configured.
 */
export function firebaseProblem(): string | null {
  getAdminDb();
  return problem;
}

/** True only when a Firestore handle can actually be built. */
export function isFirebaseConfigured(): boolean {
  return getAdminDb() !== null;
}

const REQUIRED_ENV = ["FIREBASE_PROJECT_ID", "FIREBASE_CLIENT_EMAIL", "FIREBASE_PRIVATE_KEY"];

function missingEnv(): string[] {
  return REQUIRED_ENV.filter((name) => !process.env[name]?.trim());
}

/**
 * Put a PEM key back together however the dashboard mangled it. Pasting a
 * service-account key into a hosting UI reliably produces one of: literal `\n`
 * two-character escapes, wrapping quotes that become part of the value, `\r\n`,
 * or the whole key base64-encoded to dodge newlines entirely.
 */
function normalisePrivateKey(raw: string): string {
  let key = raw.trim();

  if (
    (key.startsWith('"') && key.endsWith('"')) ||
    (key.startsWith("'") && key.endsWith("'"))
  ) {
    key = key.slice(1, -1);
  }

  // A key that arrived base64-encoded has no PEM header until it's decoded.
  if (!key.includes("BEGIN")) {
    try {
      const decoded = atob(key.replace(/\s+/g, ""));
      if (decoded.includes("BEGIN")) key = decoded;
    } catch {
      /* not base64 — fall through; signing will report a bad key */
    }
  }

  return key.replace(/\\r/g, "").replace(/\\n/g, "\n").replace(/\r/g, "");
}

/** Returns a Firestore handle, or null when credentials are absent. */
export function getAdminDb(): Firestore | null {
  if (cached !== undefined) return cached;

  const missing = missingEnv();
  if (missing.length) {
    problem =
      `Missing server environment variable${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}. ` +
      "Add them as runtime variables/secrets of the deployed site, then redeploy.";
    console.error(`[firebase] ${problem}`);
    cached = null;
    return cached;
  }

  try {
    const privateKey = normalisePrivateKey(process.env.FIREBASE_PRIVATE_KEY!);
    if (!privateKey.includes("BEGIN PRIVATE KEY")) {
      throw new Error("FIREBASE_PRIVATE_KEY is not a PEM key");
    }
    cached = new Firestore({
      projectId: process.env.FIREBASE_PROJECT_ID!.trim(),
      clientEmail: process.env.FIREBASE_CLIENT_EMAIL!.trim(),
      privateKey,
    });
  } catch (err) {
    // Almost always a mangled FIREBASE_PRIVATE_KEY: it must keep its literal
    // \n escapes, header and footer lines included.
    problem =
      "FIREBASE_PRIVATE_KEY is set but isn't a valid private key. Paste the whole " +
      '"private_key" value from the service-account JSON, including the BEGIN/END lines.';
    console.error("[firebase] Could not set up Firestore:", err);
    cached = null;
  }
  return cached;
}
