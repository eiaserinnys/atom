# Sign in with OpenID Connect

Register Atom as a confidential web client at your identity provider. Allow the
authorization code flow with S256 PKCE and register the exact callback URL,
such as `https://atom.example.com/api/auth/oidc/callback`. Atom requests
`openid profile email`.

Set `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` and
`OIDC_CALLBACK_URL` in the server environment, then restart Atom. Set
`OIDC_NAME` to customize the sign-in button. Keep the client secret on the server.
Use HTTPS for deployed instances.

Atom uses the provider’s UserInfo endpoint when the ID token omits the email.
The provider must share an email to start a new account or request a link.
Atom rejects sign-in if the ID token or a fetched UserInfo response reports
`email_verified: false`. Providers may omit the claim.

Anyone who can sign in through the provider can enroll in Atom. New accounts
start with Selected branches and can read branches shared with Everyone.
Use a provider that restricts enrollment to people you trust. Avoid providers
that let anyone sign up.

If an email matches an existing account, an Atom admin must confirm
the pending link in the users page. Confirm only after checking that the issuer
and subject belong to the intended account.

Set `OIDC_ADMIN_CLAIM` if the provider manages admin access. The ID token must
contain the JSON boolean `true` under that claim to grant Admin. Atom preserves
the last active Admin. With the setting absent, manage roles in Atom.

OIDC sessions last eight hours. A configured administrator password remains
available alongside OIDC when neither Google nor Slack is configured.
Atom ignores the password whenever Google or Slack is configured. Removing the password ends sessions issued through
that password.

Before enabling OIDC on a fresh install, configure an administrator password
with `npm run setup` or configure the provider to grant Admin through the claim.
An account already seeded with `ALLOWED_EMAIL` still needs a confirmed link, so
keep password access until an administrator has confirmed that link.

## Soulstream example

Register a web client in Soulstream with Atom's callback URL. Soulstream
accepts only `https://` return addresses. Use Soulstream's issuer URL and the
registered client ID and secret. Select `client_secret_basic` for the web client,
and set `OIDC_ADMIN_CLAIM=is_admin` to use Soulstream's Admin claim.
