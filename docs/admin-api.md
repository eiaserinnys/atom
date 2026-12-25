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
| `GET /keys` | | Agent keys with `id`, `agent_id`, `name`, `scope`, `access_scope`, `is_active` and `api_managed` |
| `POST /keys` | `agent_id`, `name`, explicit `scope` and `access_scope` | 201, agent key and `secret` |
| `PATCH /keys/:id` | One or more of `name`, `scope`, `access_scope`, `is_active` | Updated agent key |
| `POST /keys/:id/reissue` | | Updated agent key and new `secret`. The old secret stops working |
| `GET /grants` | | Grant IDs, node and subject columns, `level`, and `source` (`manual` or `api`) |
| `PUT /grants` | `node_id`, `subject` (`user`, `key`, `group`, or `everyone`), `subject_id` for named subjects, and `level` | 204. Sets or replaces the API grant at that node for that subject |
| `DELETE /grants/:id` | | 204 for an API grant. Manual grant IDs return 404 |

Roles are `admin`, `editor`, and `viewer`. Agent key scopes are `read` and `write`. Tree limits are `all` and `branches`. An Admin has whole-tree access. A branch-limited key with no applicable grants has no access. Removing grants preserves the selected limit. Grant levels are `none`, `read`, and `write`. The `everyone` subject supports `none` and `read`.

Responses use 400 for invalid input, 401 for refused credentials, 403 for manually managed or protected accounts and keys, 404 for missing targets where applicable, and 409 for conflicts. Identity and email conflicts include an `account` object with `id` and `email`.

## Ownership and sign-in

Atom creates people with a confirmed OIDC identity. Supply the provider's exact issuer and stable subject. Direct sign-in uses that identity even if the provider's email changes. Submitting an already linked identity returns 409 and identifies the existing account. A matching unlinked email also returns 409 unless you send `take_over: true`. Taking over links the existing account and gives the API control of subsequent settings changes while preserving its current settings. The password administrator cannot be taken over or edited. Atom refuses changes that would remove the last active Admin.

People and agent keys created here have `api_managed: true`. The API can update or turn off an account or agent key only while it is API-managed. An Admin can edit settings in Atom, which returns those settings to manual control.

Groups have no separate API or manual ownership. The API can rename groups created by hand, change their members, and delete them unless they have a manual grant.

API and manual grants can coexist on the same branch. The nearest grant for a subject applies. When both sources grant the same subject at the same node, the manual grant wins, including an explicit `none`. Permissions shows both sources. API grants are read-only in the dashboard, and an Admin can add a manual grant alongside them.

With [activity history](history.md) enabled, Atom records changes with the admin key ID and name. History never includes generated secrets.
