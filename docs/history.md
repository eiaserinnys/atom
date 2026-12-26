# Atom history

## Card versions

Atom always keeps card versions and deleted tree positions for 30 days. Recording starts with the first change after installation or upgrade. Earlier versions are not backfilled. Cleanup runs at startup and daily on PostgreSQL and SQLite. There is no count limit or off switch. `HISTORY_DAYS` only controls the activity log.

A deletion group ties deleted cards to their tree positions. Delete and restore records use the original group ID. Permanent erasure removes the restore data, so its per-card record keeps the actor and time without the group ID. Keeping that ID would still link erased cards to one another without helping anyone restore them.

## Activity log

Set `HISTORY_DAYS` to an integer from 1 through 3650 and restart Atom to record history. With the variable unset, Atom records no activity log entries. Admins can still view any history already stored.

Open **Settings → History** to filter by person or API key, branch node ID, event kind, and time. The branch filter includes the node itself and its current descendants. The list opens with 50 entries. Use Load more to see older entries. CSV export includes all entries matching the applied filters. Unknown callers, such as an unauthenticated request, have no saved identity.

Card and tree changes and permission updates are recorded in the same database transaction as the change. An approved move request records the moved node and the person who approved it. A batch contributes one event per affected node. History shows current titles for nodes that still exist, alongside their IDs. Permission events include the target and changed settings. The event stores its action, outcome, timestamp, and available caller and node identifiers. It excludes card text, search terms, API secrets, and login tokens.

Reads and searches are written by a background queue. Identical reads from the same caller are folded into one entry for 60 seconds. The queue also writes sign-ins and refusals, including OpenID Connect callbacks. Account provisioning, confirmed link decisions, and role changes from OpenID Connect are recorded in the transaction that makes the change. Atom expires old entries at startup and then once a day while recording is enabled. PostgreSQL and SQLite both store the history locally.

An owner-bound key records both the person and key. Deleting it preserves the history entry’s key ID and name and the card’s person and text label. Cards and versions lose their key links. Turning the key off preserves those links.

A whole deletion restored from Deleted cards contributes one `restore_card` change for the top node in the restore transaction. It includes no titles, text, counts or other card IDs. Failed or empty restores contribute nothing. Each restored card gets its own restore revision with the original deletion ID. Restored links do not get revisions. Access rules are never restored.

## Checks and disputes

Editors can send `POST /cards/:id/check` in the browser, `POST /api/cards/:cardId/check` with a write key, or call `check_card` with a card ID. Send `state` (`checked` or `disputed`) and the current `expected_version`. A stale version returns HTTP 409. A check records the time and actor and clears a dispute. Disputing keeps the previous check. Both actions appear in enabled activity history and refresh open cards without changing the edit time or version.

A dispute or a check older than 180 days sets `may_be_out_of_date`. Never-checked cards start unflagged. Search halves relevance within each match group. Jev adjusts only the final order and returns the original scores. Deletion and restoration preserve the check and dispute.

An edit can include an optional `edit_reason` of up to 500 characters. The Versions panel shows it to editors who can see the saved version. A reason by itself is rejected. Editing leaves checks and disputes intact.
