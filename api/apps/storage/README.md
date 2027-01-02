# Storage Service

Content-Addressable Storage (CAS) over a **driver-based OSS provider**. The service
holds metadata + the dedup index in Redis and delegates all bytes to an object
store — it no longer serves files from its own disk/port.

## Provider selection (`STORAGE_PROVIDER`)

| value | backend | use |
|-------|---------|-----|
| `local` (default) | the single-file local OSS server (`oss/local-oss-server.js`), **mounted in-process** by this service | dev / test / CI / single-machine self-hosting |
| `aliyun` | Aliyun OSS via `ali-oss` | production at scale / multi-host |

Pick the backend in config; the asset logic is vendor-neutral (it branches on
`store.capabilities()`, never on a vendor name). Adding S3/MinIO later is a new
driver under `oss/` implementing the same interface — no change to `logic/asset.js`.

```
logic/asset.js ──uses──> oss/index.js (createStorageProvider)
                              ├── oss/driver-aliyun.js  → ali-oss (prod)
                              └── oss/driver-local.js   → HTTP → oss/local-oss-server.js (dev/test)
oss/keying.js   — sha256 → 2/2/2 object key (byte-identical to the legacy on-disk layout: zero-copy migration)
oss/presign.js  — shared HMAC for the local driver/server presigned URLs
```

## How files are served

The storage service **does not serve bytes**. `resolve` / `list` / `multi` return
**absolute object-store URLs**:

- `visibility='public'` + `access=public` (default) → stable public/CDN URL (`OSS_CDN_BASE/<key>`, or the
  local server's `http://host:<storage-port>/_oss/solo/<key>`).
- `visibility='internal' | 'private'` (under ANY `access` mode), OR `access=private` → time-bounded signed URL (`presignGet`), and `local-oss` enforces signature verification on non-public objects even when `STORAGE_ACCESS=public`.

**URLs are never persisted.** An asset row stores `{key, sha256, …}` only; the URL
is concatenated at resolve time from the live config. Changing the base config
therefore re-points **every asset, past and future, with zero migration** — no
backfill script, ever.

**Two origins, two audiences** (local provider): `LOCAL_OSS_ENDPOINT` is how *this
process* reaches the object store (loopback is correct); `LOCAL_OSS_OUTWARD_ORIGIN`
is how it tells *everyone else* to (the public host of a reverse proxy that maps to
the endpoint). On any deployment where browsers are not on the storage machine,
set the outward origin — otherwise `private`-mode signed URLs point at loopback and
every remote client gets dead links that *look like* failed uploads or a broken
proxy. Swapping the host is signature-safe: the presign canonical string contains
no host. See `docs/feedback/done/local-oss-outward-base-only-covers-public-access.md`.

`GET /file/:id?s=sm|md|lg` is kept only as a **back-compat 302 redirect** to the
provider URL (anonymous redirect allowed only for `visibility='public'`; non-public assets require an HMAC `token` + `expires` query signed with `STORAGE_ROUTE_SECRET`). The Router's `/assets` static serving is
disabled by default (`ENABLE_STATIC_ASSETS` opt-in).

## Thumbnails & On-the-Fly Image Processing (`STORAGE_THUMBNAIL_MODE`)

- `pregenerate` (default) — on upload, `sharp` produces sm/md/lg thumbnails (transparent PNG/WebP preserved as `.webp`, opaque images as `.jpg`) and uploads
  them as separate objects (`<key>_<label>.jpg|webp`). `resolve`/`list` responses include
  a `thumbnails` map of direct URLs. `storage.thumbnail.rebuild` regenerates them
  from the stored original. `local-oss` also supports Aliyun-compatible `?x-oss-process=image/resize,...` with bounded on-disk `.cache/thumb` LRU caching and `ETag`/`304` conditional responses.
- `off` — originals only (used by unit tests / simulation).

## Config / env

| env | default | meaning |
|-----|---------|---------|
| `STORAGE_PROVIDER` | `local` | `local` \| `aliyun` |
| `STORAGE_ACCESS` | `public` | `public` (unsigned URLs for `visibility='public'` assets) \| `private` (signed URLs for all assets) |
| `STORAGE_DEFAULT_VISIBILITY` | `internal` | default `visibility` when omitted on `upload` / `presign` / `external` |
| `STORAGE_MAX_DIRECT_BYTES` | `134217728` (128MB) | max byte size accepted by `storage.asset.presign` direct upload |
| `STORAGE_REAP_INTERVAL_MS` | `60000` | background sweep interval for expiring `ttlSec` temporary assets |
| `STORAGE_ROUTE_SECRET` | `LOCAL_OSS_SECRET` | HMAC secret gating `/file/:id` redirects for non-public assets |
| `STORAGE_THUMBNAIL_MODE` | `pregenerate` | `pregenerate` \| `off` |
| `STORAGE_SIGNED_URL_TTL` | `1800` | signed URL TTL (s) |
| `LOCAL_OSS_ENDPOINT` | *(derived)* `http://127.0.0.1:<storage-port>/_oss` | object-store origin. **Setting it means "an external object store runs elsewhere"** — the in-process mount is then skipped |
| `LOCAL_OSS_SECRET` | `solo-local-oss-dev-secret` | shared HMAC/Bearer secret (server + driver must match). 🔴 The default is a **public constant**; `init.sh` mints a per-project one. With it, asset urls are forgeable and the Bearer lists/bulk-deletes the bucket — so `STORAGE_ACCESS=private` **refuses to start** on the default |
| `LOCAL_OSS_IN_PROCESS` | *(auto)* | force the in-process mount on/off |
| `LOCAL_OSS_MOUNT_PATH` | `/_oss` | mount path on this service's port |
| `LOCAL_OSS_ROOT` | `UPLOAD_DIR` | disk directory backing the bucket |
| `UPLOAD_DIR` | `<project>/uploads/assets` | default for `LOCAL_OSS_ROOT`. ⚠️ Bundles before the fix resolved it to `<project>/../uploads/assets` (one level too high — shared by every project on the machine, outside project backups). A stack whose own assets are still there **refuses to start** with a one-line fix; pin `UPLOAD_DIR` to keep the old location |
| `LOCAL_OSS_PUBLIC_READ` | follows `STORAGE_ACCESS` | allow unsigned GET |
| `LOCAL_OSS_OUTWARD_ORIGIN` | — | scheme+host(+mount) **others** should use to reach the store (a reverse proxy mapping to `LOCAL_OSS_ENDPOINT`). Swapped into every URL handed out — signed URLs in `private` mode, `publicBase` default in `public` mode. Does **not** change self-access and does **not** skip the in-process mount |
| `LOCAL_OSS_PUBLIC_BASE` | `<outward-or-endpoint>/<bucket>` | **`public` mode only**: full base for unsigned URLs, bucket segment included. Ignored in `private` mode — that's what `LOCAL_OSS_OUTWARD_ORIGIN` is for (boot warns if you set only this under `private`) |
| `OSS_REGION` / `OSS_BUCKET` | `oss-cn-hangzhou` / — | Aliyun bucket |
| `OSS_KEY_ID` / `OSS_KEY_SECRET` | — | Aliyun RAM AccessKey (PutObject/GetObject/DeleteObject/ListObjects) |
| `OSS_CDN_BASE` | — | public CDN base (no trailing slash) |

`ali-oss` is an optional dependency (declared at the workspace root
`api/package.json`); with `provider=local` it isn't required.

## Local OSS server

With `provider=local` this service **mounts the object store in its own process**,
on its own port, at `/_oss` (root = `UPLOAD_DIR`, so existing files serve
unchanged). Nothing else to start, no second port to allocate.

> **Why it works this way** (v1.2.3). It used to be a separate process on a fixed
> `:8755` that only `deploy/dev.sh` ever started — no production launcher did. So
> every stack started by `deploy/run.sh` had a 100 %-broken upload path: tests
> green, `list` fine, and the first real `storage.asset.upload` days later failing
> with a bare `ECONNREFUSED`. A fixed default port was also a cross-stack hazard:
> two stacks on one machine shared `:8755` *and* the same default secret, so the
> second one would silently write its assets into the first one's directory. Both
> problems disappear with the mount. See
> `docs/feedback/done/storage-local-oss-server-never-started.md`.

It is still NOT a Solo microservice (no `services.json` entry, no Router auth of
its own — it authenticates with the shared secret / presigned URLs). To give it
its own process or host, run `node deploy/local-oss.js` and point the service at
it with `LOCAL_OSS_ENDPOINT` (which also disables the in-process mount).

## Architecture notes

1. **Dedup**: SHA-256 content-addressing + a Redis `STORAGE:SHA256:<sha>` index. The
   provider is a dumb key→bytes store; it never hashes.
2. **Hashing** is offloaded to a Worker pool (`logic/worker.js`) with per-task id
   correlation (prevents cross-user sha256 drift; see issue_20260425).
3. **CAS delete** removes the object (and thumbnails) only when no other asset
   record references the same sha256.

## Tests

- `tests/oss-keying.test.js`, `tests/oss-provider.test.js` — hermetic; boot the
  local OSS server in-process, mock `ali-oss` (in the CI allow-list).
- `tests/scripts/unit.test.js` (`npm test`) and the autocheck simulation boot an
  in-process local OSS server too. Run autocheck: `node api/autocheck/checker.js api/apps/storage`.
