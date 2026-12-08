# Consumed Instagram media cleanup

Scheduled social publication removes at most 50 verified Instagram job images or
Story videos (32 MiB total) before uploading the next job. It uses the existing
R2 bucket, credentials, dependency lockfile, and Actions job. No paid service or
additional scheduled workflow is required.

A file is eligible only when its immutable manifest is valid, every consumer has
completed or was explicitly skipped, matching provider IDs remain in the queue,
and both preparation and final consumer updates are at least seven days old.
Pending, accepted, ambiguous, failed, recent, historical, and shared unresolved
references are retained. Open Graph images and all editorial carousel assets are
always retained to preserve public previews.

Each deletion checks the object's SHA-256 metadata, size, and media type with
HEAD, deletes the exact immutable key, then confirms absence with another HEAD.
The cleanup ledger in `state/r2-cleanup.json` is written atomically after each
verified deletion. The workflow commits partial progress even if a later request
fails. If interrupted between deletion and checkpoint, the next run reconciles
the missing object instead of deleting it again. Publication IDs and existing
queue manifests remain intact.

Preview without credentials or external requests:

```sh
npm run cleanup:r2 -- --state state
```

The existing automatic publication and R2 flags must both be enabled to apply:

```sh
npm run cleanup:r2 -- --state state --apply
```

R2 Standard deletes are free. This adds at most 100 Class B HEAD operations per
scheduled run, within the existing free allowance at the current publishing
frequency and usage. It does not perform a bucket listing or increase upload,
storage, or request limits. Pricing: https://developers.cloudflare.com/r2/pricing/

If cleanup cannot establish a safe deletion or lacks delete permission, the run
fails before publication. A subsequent `bridge_retryable` also fails the workflow
after preserving state, so a blocked publishing run no longer appears healthy.
