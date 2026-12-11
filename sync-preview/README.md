# Incremental sync prototype (not deployed)
 
Run `node --test sync-preview/sync-delta.test.mjs` at the branch root. The module takes legacy, photo-hydrated backup JSON and emits changes plus only photo contents not already in a confirmed photo manifest. Its restore path reconstructs the legacy JSON; a missing or corrupt photo aborts restoration. Tests use synthetic data only.
 
## Production cutover requirements
 
- The current Drive v3 media endpoint replaces the whole JSON blob; its resumable byte ranges describe chunks of a replacement, not in-place differences in old JSON. Private content-addressed photo files and journal entries should live in the existing OAuth application's `appDataFolder`. The last working legacy JSON and existing sharing permissions must not be touched during the pilot.
- A Drive adapter must verify each content-addressed photo upload before exposing its journal entry, use durable operation IDs/retry deduplication, enumerate all pages, and treat uncertain listing results as failures. It must not claim a plain version GET plus PATCH is atomic. Concurrent publishes and delayed list results must be tested against Drive. For the first pilot use a separate store and preserve losing journal entries rather than overwriting or dropping them.
- Stable entry IDs allow independent field edits. Alias and settings updates preserve their original shape. Legacy arrays, reorder/structural changes, and same-field edits can fail closed; a production conflict UI must let the owner inspect both sides. Never silently resurrect deleted records or choose between conflicting edit and deletion. Frozen complete snapshots remain necessary for recovery and for cutover reversal.
- Older devices only read and write the legacy full backup. They will not see a delta journal; live activation requires a verified update of devices, drift detection against the legacy snapshot, a restore test from a different device, and a rollback path that materializes the full current data before resuming old sync.
- The current Google Sheets updater reads the existing single-JSON mirror file. Keep its ID and data contract; do not silently trim photos or switch the scheduled updater to journal files. Either retain its existing backfill path while trialing privately, or separately verify a complete replacement reading all journal entries. Confirm with the owner before an activation that affects these workflows.
 
Reference: https://developers.google.com/workspace/drive/api/guides/manage-uploads and https://developers.google.com/workspace/drive/api/guides/appdata .
