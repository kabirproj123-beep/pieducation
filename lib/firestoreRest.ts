/**
 * A small Firestore client over the REST API — server only.
 *
 * Why not firebase-admin: its Firestore SDK generates code at runtime
 * (protobufjs → `new Function`), which Cloudflare Workers forbid, so every
 * Firestore call failed there with "Code generation from strings disallowed".
 * This speaks plain HTTPS with `fetch` and signs the service-account JWT with
 * Web Crypto, so it runs on Workers and on Node alike.
 *
 * It mirrors exactly the slice of the Admin SDK this app uses —
 * `collection().doc().get/set/update/create/delete`, `collection().get()`,
 * `orderBy().limit().get()`, `limit().get()` and `count().get()` — so call
 * sites read the same as before. Timestamps come back as ISO strings (the app
 * stores dates as ISO strings anyway).
 */
import "server-only";

export interface ServiceAccount {
  projectId: string;
  clientEmail: string;
  privateKey: string;
}

type DocData = Record<string, unknown>;
type FsValue = Record<string, unknown>;
type FsDocument = { name: string; fields?: Record<string, FsValue> };

const SCOPE = "https://www.googleapis.com/auth/datastore";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

/* ------------------------------------------------------------------------ */
/* Value encoding                                                           */
/* ------------------------------------------------------------------------ */

function encodeValue(v: unknown): FsValue {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === "boolean") return { booleanValue: v };
  if (typeof v === "number") {
    return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  }
  if (typeof v === "bigint") return { integerValue: v.toString() };
  if (typeof v === "string") return { stringValue: v };
  if (v instanceof Date) return { timestampValue: v.toISOString() };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(encodeValue) } };
  if (typeof v === "object") return { mapValue: { fields: encodeFields(v as DocData) } };
  throw new Error(`Firestore cannot store a value of type ${typeof v}`);
}

function encodeFields(data: DocData): Record<string, FsValue> {
  const out: Record<string, FsValue> = {};
  for (const [k, v] of Object.entries(data)) {
    if (v !== undefined) out[k] = encodeValue(v);
  }
  return out;
}

function decodeValue(v: FsValue): unknown {
  if ("nullValue" in v) return null;
  if ("booleanValue" in v) return v.booleanValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return Number(v.doubleValue);
  if ("stringValue" in v) return v.stringValue;
  if ("timestampValue" in v) return v.timestampValue;
  if ("referenceValue" in v) return v.referenceValue;
  if ("bytesValue" in v) return v.bytesValue;
  if ("geoPointValue" in v) return v.geoPointValue;
  if ("arrayValue" in v) {
    const values = (v.arrayValue as { values?: FsValue[] }).values ?? [];
    return values.map(decodeValue);
  }
  if ("mapValue" in v) {
    return decodeFields((v.mapValue as { fields?: Record<string, FsValue> }).fields);
  }
  return undefined;
}

function decodeFields(fields: Record<string, FsValue> | undefined): DocData {
  const out: DocData = {};
  for (const [k, v] of Object.entries(fields ?? {})) out[k] = decodeValue(v);
  return out;
}

/** Top-level field names for an update mask; odd characters need backticks. */
function fieldPath(key: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)
    ? key
    : "`" + key.replace(/\\/g, "\\\\").replace(/`/g, "\\`") + "`";
}

/* ------------------------------------------------------------------------ */
/* Auth — service-account JWT, RS256 via Web Crypto                         */
/* ------------------------------------------------------------------------ */

function base64url(input: ArrayBuffer | string): string {
  const bytes =
    typeof input === "string" ? new TextEncoder().encode(input) : new Uint8Array(input);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pemToDer(pem: string): ArrayBuffer {
  const b64 = pem
    .replace(/-----BEGIN [^-]+-----/, "")
    .replace(/-----END [^-]+-----/, "")
    .replace(/\s+/g, "");
  const bin = atob(b64);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return buf.buffer;
}

/* ------------------------------------------------------------------------ */
/* Snapshots and references                                                 */
/* ------------------------------------------------------------------------ */

export class DocumentSnapshot {
  constructor(
    readonly ref: DocumentReference,
    private readonly fields: DocData | undefined,
  ) {}
  get id(): string {
    return this.ref.id;
  }
  get exists(): boolean {
    return this.fields !== undefined;
  }
  data(): DocData | undefined {
    return this.fields;
  }
}

/** A snapshot from a query: always exists, so `data()` is never undefined. */
export class QueryDocumentSnapshot extends DocumentSnapshot {
  override data(): DocData {
    return super.data()!;
  }
}

export class QuerySnapshot {
  constructor(readonly docs: QueryDocumentSnapshot[]) {}
  get empty(): boolean {
    return this.docs.length === 0;
  }
  get size(): number {
    return this.docs.length;
  }
}

export class DocumentReference {
  constructor(
    private readonly db: Firestore,
    readonly parent: CollectionReference,
    readonly id: string,
  ) {}

  get path(): string {
    return `${this.parent.id}/${this.id}`;
  }

  private get url(): string {
    return `${this.db.documentsUrl}/${encodeURIComponent(this.parent.id)}/${encodeURIComponent(this.id)}`;
  }

  async get(): Promise<DocumentSnapshot> {
    const res = await this.db.request(this.url, { method: "GET" }, [404]);
    if (res.status === 404) return new DocumentSnapshot(this, undefined);
    const doc = (await res.json()) as FsDocument;
    return new DocumentSnapshot(this, decodeFields(doc.fields));
  }

  /** Create or fully replace the document. */
  async set(data: DocData): Promise<void> {
    await this.db.request(this.url, {
      method: "PATCH",
      body: JSON.stringify({ fields: encodeFields(data) }),
    });
  }

  /** Change the given top-level fields; fails if the document is missing. */
  async update(data: DocData): Promise<void> {
    const params = new URLSearchParams({ "currentDocument.exists": "true" });
    for (const key of Object.keys(data)) params.append("updateMask.fieldPaths", fieldPath(key));
    await this.db.request(`${this.url}?${params}`, {
      method: "PATCH",
      body: JSON.stringify({ fields: encodeFields(data) }),
    });
  }

  /** Write the document only if it does not exist yet; rejects otherwise. */
  async create(data: DocData): Promise<void> {
    const url =
      `${this.db.documentsUrl}/${encodeURIComponent(this.parent.id)}` +
      `?documentId=${encodeURIComponent(this.id)}`;
    await this.db.request(url, {
      method: "POST",
      body: JSON.stringify({ fields: encodeFields(data) }),
    });
  }

  async delete(): Promise<void> {
    await this.db.request(this.url, { method: "DELETE" }, [404]);
  }
}

type Direction = "asc" | "desc";

export class Query {
  constructor(
    protected readonly db: Firestore,
    readonly id: string,
    private readonly order: { field: string; dir: Direction }[] = [],
    private readonly max?: number,
  ) {}

  orderBy(field: string, dir: Direction = "asc"): Query {
    return new Query(this.db, this.id, [...this.order, { field, dir }], this.max);
  }

  limit(n: number): Query {
    return new Query(this.db, this.id, this.order, n);
  }

  count(): { get(): Promise<{ data(): { count: number } }> } {
    return {
      get: async () => {
        const res = await this.db.request(`${this.db.documentsUrl}:runAggregationQuery`, {
          method: "POST",
          body: JSON.stringify({
            structuredAggregationQuery: {
              structuredQuery: this.structured(),
              aggregations: [{ alias: "count", count: {} }],
            },
          }),
        });
        const rows = (await res.json()) as {
          result?: { aggregateFields?: Record<string, FsValue> };
        }[];
        const field = rows.find((r) => r.result)?.result?.aggregateFields?.count;
        const count = field ? Number(decodeValue(field)) : 0;
        return { data: () => ({ count }) };
      },
    };
  }

  async get(): Promise<QuerySnapshot> {
    const res = await this.db.request(`${this.db.documentsUrl}:runQuery`, {
      method: "POST",
      body: JSON.stringify({ structuredQuery: this.structured() }),
    });
    const rows = (await res.json()) as { document?: FsDocument }[];
    const col = this.db.collection(this.id);
    return new QuerySnapshot(
      rows
        .filter((r) => r.document)
        .map((r) => {
          const id = r.document!.name.split("/").pop()!;
          return new QueryDocumentSnapshot(col.doc(id), decodeFields(r.document!.fields));
        }),
    );
  }

  private structured(): Record<string, unknown> {
    const q: Record<string, unknown> = { from: [{ collectionId: this.id }] };
    if (this.order.length) {
      q.orderBy = this.order.map((o) => ({
        field: { fieldPath: fieldPath(o.field) },
        direction: o.dir === "desc" ? "DESCENDING" : "ASCENDING",
      }));
    }
    if (this.max !== undefined) q.limit = this.max;
    return q;
  }
}

export class CollectionReference extends Query {
  constructor(db: Firestore, id: string) {
    super(db, id);
  }

  doc(id: string): DocumentReference {
    return new DocumentReference(this.db, this, id);
  }
}

/* ------------------------------------------------------------------------ */
/* Client                                                                   */
/* ------------------------------------------------------------------------ */

export class Firestore {
  readonly documentsUrl: string;
  private token: { value: string; expiresAt: number } | null = null;
  private key: Promise<CryptoKey> | null = null;

  constructor(private readonly creds: ServiceAccount) {
    this.documentsUrl =
      `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(creds.projectId)}` +
      `/databases/(default)/documents`;
  }

  collection(id: string): CollectionReference {
    return new CollectionReference(this, id);
  }

  /** Fetch with auth; throws on any status not in `allow` that isn't 2xx. */
  async request(url: string, init: RequestInit, allow: number[] = []): Promise<Response> {
    const res = await fetch(url, {
      ...init,
      headers: {
        authorization: `Bearer ${await this.accessToken()}`,
        "content-type": "application/json",
      },
    });
    if (res.ok || allow.includes(res.status)) return res;
    const text = await res.text().catch(() => "");
    let message = text;
    try {
      message = (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? text;
    } catch {
      /* not JSON */
    }
    const err = new Error(`Firestore ${init.method} ${res.status}: ${message}`);
    (err as Error & { status?: number }).status = res.status;
    throw err;
  }

  private signingKey(): Promise<CryptoKey> {
    this.key ??= crypto.subtle.importKey(
      "pkcs8",
      pemToDer(this.creds.privateKey),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
    return this.key;
  }

  private async accessToken(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    if (this.token && this.token.expiresAt - 60 > now) return this.token.value;

    const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = base64url(
      JSON.stringify({
        iss: this.creds.clientEmail,
        scope: SCOPE,
        aud: TOKEN_URL,
        iat: now,
        exp: now + 3600,
      }),
    );
    const unsigned = `${header}.${claims}`;
    const sig = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      await this.signingKey(),
      new TextEncoder().encode(unsigned),
    );

    const res = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: `${unsigned}.${base64url(sig)}`,
      }),
    });
    if (!res.ok) {
      throw new Error(`Google token exchange failed (${res.status}): ${await res.text()}`);
    }
    const body = (await res.json()) as { access_token: string; expires_in: number };
    this.token = { value: body.access_token, expiresAt: now + body.expires_in };
    return body.access_token;
  }
}
