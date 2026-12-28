# Atom admin API

A signed-in Admin can create, rename, and turn off admin keys under **Settings → Permissions → Admin API keys**. An admin key can manage Atom's permission setup through `/api/admin/v1`. Use HTTPS and keep the key in your system's secret store.

Send `Authorization: Bearer <admin-key>` on every request under `/api/admin/v1`. This API accepts only admin keys. Admin keys cannot access MCP, content routes, or the browser settings API.

## Admin key lifecycle

The browser calls these JSON endpoints with the signed-in Admin session. Use the same session authentication if calling them over REST.

| Method and path | Request | Response |
| --- | --- | --- |
| `GET /api/config/admin-keys` | | Array of key metadata |
| `POST /api/config/admin-keys` | `{"name":"Provisioning"}` | 201, key metadata and `secret` |
| `PATCH /api/config/admin-keys/:id` | `name` and/or `is_active: false` | Updated key metadata |

Atom returns the secret only on creation. The server generates 32 random bytes, encodes them as base64url with an `atom_admin_` prefix, and stores a SHA-256 hash of the complete credential. Each request looks up the hash and active state in the database. Creation and deactivation apply to the next request. To replace an admin key, create a new one and turn the old one off.

## Provisioning endpoints

The paths below are relative to `/api/admin/v1`. Send JSON for POST, PATCH, and PUT. List endpoints return complete arrays without paging.

| Method and path | Request | Response |
| --- | --- | --- |
| `GET /status` | | `{"version":1,"oidc_issuer":null}`, with the issuer URL when configured |
| `GET /nodes` | Optional `parent` node UUID. Omit for top-level branches | Branch IDs, titles, parents and whether they have children |
| `GET /people` | | People with `id`, `email`, `name`, `role`, `access_scope`, `is_active`, `api_managed`, and `identities` containing issuer, subject, and confirmation state |
| `POST /people` | `issuer`, `subject`, `email`, `name`, explicit `access_scope`. Optional `role` (default `viewer`) and `take_over` | 201, person |
| `PATCH /people/:id` | One or more of `role`, `access_scope`, `is_active` | Updated person |
| `GET /groups` | | Groups with `id`, `name` and `members` (person IDs) |
| `POST /groups` | `name` | 201, group |
| `PATCH /groups/:id` | `name` | Updated group |
| `PUT /groups/:id/members/:userId` | `{"member":true}` adds membership. `false` removes it | 204 |
| `DELETE /groups/:id` | | 204. A group with a manual grant returns 409 |
| `GET /keys` | | Agent keys with `id`, `owner_user_id`, `agent_id`, `name`, `scope`, `access_scope`, `is_active` and `api_managed` |
| `POST /keys` | `agent_id`, `name`, explicit `scope` and exactly one of `access_scope` or `owner_user_id` | 201, agent key and `secret` |
| `PATCH /keys/:id` | One or more of `name`, `scope`, `access_scope`, `is_active` | Updated agent key |
| `POST /keys/:id/reissue` | | Updated agent key and new `secret`. The old secret stops working |
| `GET /grants` | | Grant IDs, node and subject columns, `level`, and `source` (`manual` or `api`) |
| `PUT /grants` | `node_id`, `subject` (`user`, `key`, `group`, or `everyone`), `subject_id` for named subjects, and `level` | 204. Sets or replaces the API grant at that node for that subject |
| `DELETE /grants/:id` | | 204 for an API grant. Manual grant IDs return 404 |

Roles are `admin`, `editor`, and `viewer`. Agent key scopes are `read` and `write`. Tree limits are `all` and `branches`. An Admin has whole-tree access. A branch-limited key with no applicable grants has no access. Removing grants preserves the selected limit. Grant levels are `none`, `read`, and `write`. The `everyone` subject supports `none` and `read`.

An owner-bound key is a server-side credential for search, saving reusable knowledge and fetching personal skills. Never pass it to agent processes or shared instruction loaders. Store the secret when issued. Each request uses the active owner's current permissions, including groups and everyone. A viewer or read-only key cannot write. Browser and Admin operations are unavailable even for an Admin's key. Missing or inactive owners invalidate the key.

Only the admin API can reissue an owner-bound key. Use `POST /api/admin/v1/keys/:id/reissue`. The dashboard rejects reissue requests with 403 and leaves the existing secret unchanged.

The owner is fixed. Omit access_scope and grants for these keys. Leave them out of permission sync: omission keeps them unchanged and naming one rejects the entire preview or apply. Signed-in Admins can turn them off or permanently delete them on the keys page.

Responses use 400 for invalid input, 401 for refused credentials, 403 for manually managed or protected accounts and keys, 404 for missing targets where applicable, and 409 for conflicts. Identity and email conflicts include an `account` object with `id` and `email`.

## Ownership and sign-in

Atom creates people with a confirmed OIDC identity. Supply the provider's exact issuer and stable subject. Direct sign-in uses that identity even if the provider's email changes. Submitting an already linked identity returns 409 and identifies the existing account. A matching unlinked email also returns 409 unless you send `take_over: true`. Taking over links the existing account and gives the API control of subsequent settings changes while preserving its current settings. The password administrator cannot be taken over or edited. Atom refuses changes that would remove the last active Admin.

People and agent keys created here have `api_managed: true`. The API can update or turn off an account or agent key only while it is API-managed. Editing settings in Atom returns ordinary keys and accounts to manual control. Owner-bound keys stay API-managed when an Admin changes their status or read/write scope.

Groups have no separate API or manual ownership. The API can rename groups created by hand, change their members, and delete them unless they have a manual grant.

API and manual grants can coexist on the same branch. The nearest grant for a subject applies. When both sources grant the same subject at the same node, the manual grant wins, including an explicit `none`. Permissions shows both sources. API grants are read-only in the dashboard, and an Admin can add a manual grant alongside them.

With [activity history](history.md) enabled, Atom records changes with the admin key ID and name. History never includes generated secrets.

## Preview and apply a complete permission description

Use `POST /api/admin/v1/permissions/preview` to see what the full description would change. Send the same JSON to `POST /api/admin/v1/permissions/apply`, with the returned `fingerprint` added as a top-level property.

```json
{
  "people": [
    {
      "issuer": "https://identity.example",
      "subject": "directory-admin",
      "email": "admin@example.test",
      "name": "Directory Admin",
      "admin": true,
      "grants": []
    },
    {
      "issuer": "https://identity.example",
      "subject": "directory-editor",
      "email": "editor@example.test",
      "name": "Directory Editor",
      "admin": false,
      "grants": [
        {"node_id": "cda2074f-eeb9-468b-800f-30782ef4fa90", "level": "write"}
      ]
    }
  ],
  "keys": [
    {
      "agent_id": "catalog-reader",
      "name": "Catalog Reader",
      "scope": "read",
      "access_scope": "branches",
      "grants": [
        {"node_id": "cda2074f-eeb9-468b-800f-30782ef4fa90", "level": "read"}
      ]
    }
  ],
  "adopt": [
    {
      "id": "435fa3a9-3bda-4420-97f5-7c743b00fd60",
      "node_id": "cda2074f-eeb9-468b-800f-30782ef4fa90",
      "subject": "user",
      "subject_id": "6ec218cb-a2ec-49ea-973e-afac7e09ca57",
      "level": "write"
    }
  ]
}
```

- **People** use the configured issuer and a stable subject. New and API-managed people receive the Admin or editor role and the Selected branches setting. The Admin role gives whole-tree access. Confirmed identities keep their existing account email. An omitted API-managed person is disabled. Manually managed linked people keep their role, access limit and active state, and can receive API grants. An eligible unlinked email match requires explicit `take_over: true`. Bulk takeover links the existing account, sets it to Selected branches, and shows any access loss. Pending links and the password account are protected.
- **Keys** are existing API-managed agent keys. Create them through `POST /keys` first. A key limited to selected branches can have an empty grant list. This leaves it active with any applicable manual and public access. An omitted API-managed key without an owner is disabled and set to Selected branches. Manual grants remain available if the key is reactivated. Use `access_scope: "all"` with an empty grant list to explicitly give whole-tree access.
- **Grants** list one entry per branch for each principal. `none` is an explicit grant level. Apply replaces all API grants. It deletes API group and everyone grants because the description cannot express them. Manual grants, groups and memberships stay in place. The optional `adopt` array removes only matching manual grants, using the grant ID, node, subject and level returned by `GET /grants`. Omit `subject_id` for `everyone`.

The preview includes `changes` with effective branch access before and after, losses first. `retained` shows extra access from an own grant, a group, the whole tree or a role, with entries marked `api_access_ends` first. This flag means the person or key is losing some API-managed access. It applies to the subject as a whole and can appear on a branch where that subject keeps access. `everyone` shows public access once per branch. `shortfalls` identifies where the description gives more access than the result. `accounts` lists creation, activation, deactivation, takeover and role changes. Role transitions show `role_before` and `role_after`, including when a viewer becomes an editor. A new person has only `role_after`. Admin transitions also show `admin_before` and `admin_after`. `problems` lists skipped entries, including missing branches or keys, manual key name conflicts, email collisions, pending identity links and stale adoption records.

A successful apply returns the preview it applied. If the description or current permission state has changed, Atom returns 409 with a fresh `preview` and leaves permissions as they were. Review that response before retrying. Malformed or repeated entries, a different issuer, and descriptions without an Admin are rejected with 400. A concurrent apply or a result without an active Admin returns 409. The permission writes and the apply summary in activity history commit together.

The bulk description accepts Soulstream's `owner@local` address and reports `reserved_owner_email` for it. Atom reserves that address for its password account and skips provisioning or takeover. For other email conflicts, `can_take_over: true` identifies an unlinked account eligible for explicit takeover in a fresh preview.

## Card access

Send `POST /api/admin/v1/card-access` with an admin key and a JSON object containing `card_ids`, an array of 1 to 20 card UUIDs.

The response contains `cards` in request order. Each entry has `card_id`, `found`, `readers` and `writers`. Top-level `readers` and `writers` contain only people who can read or write every requested card, respectively. An unknown ID has `found: false` and empty lists, so both intersections are empty.

Each person has an Atom `id` and an `identities` array of confirmed `issuer` and `subject` pairs. Disabled accounts are omitted. No emails or card content are returned. As with direct card access, any readable home grants a read. A symlink alone grants no access. Writes follow the home used by `check_card`.
