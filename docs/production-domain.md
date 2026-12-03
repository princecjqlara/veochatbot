# Production domain configuration

The production origin is **https://veosystem.vercel.app**. The local `.vercel/project.json` must link to the project that owns this verified production domain. Project names can differ from the public hostname.

The production environment uses:

```text
NEXTAUTH_URL=https://veosystem.vercel.app
PUBLIC_APP_URL=https://veosystem.vercel.app
FACEBOOK_WEBHOOK_URL=https://veosystem.vercel.app/api/facebook/webhook
```

Retain the existing authentication, Facebook app, webhook verification, cron, database and integration credentials. Local development can continue using `NEXTAUTH_URL=http://localhost:3000`.

## Facebook callbacks

| App | Object | Production callback |
| --- | --- | --- |
| VEO primary app | page, ad_account, permissions | `https://veosystem.vercel.app/api/facebook/webhook` |

The production setup and audit scripts are restricted to VEO app `1303511521581652`. Tokko is managed separately; these scripts do not read, verify, or change its app subscriptions. Field repair is restricted to Pages subscribed to the VEO app.

On December 3, 2026 the primary app's `page`, `ad_account` and `permissions` subscriptions were updated and read back as active on the new domain. Its route passed the verification handshake, signed empty delivery and invalid-signature rejection checks. A read-only audit verified all 15 saved Pages are subscribed to the primary app with no Page errors.

An earlier run also changed Tokko's Page callback. The user subsequently directed that Tokko receive no further changes, so its current settings are preserved pending a separate task. Existing historical backups retain the prior callback configuration. VEO's setup instructions and commands exclude Tokko.

Inspect the concrete callback changes with:

```powershell
node scripts/migrate-production-webhooks.mjs
```

After deploying the matching environment and webhook routes, apply them with:

```powershell
node scripts/migrate-production-webhooks.mjs --apply
```

The script verifies project ownership, performs the Meta verification handshake, checks a signed empty delivery through VEO's primary route, and confirms invalid signatures are rejected before changing callbacks. It saves a callback backup under `.vercel` and verifies the saved fields and versions after the update. The checks contain no customer message events.

In Meta's Facebook Login settings, the primary app's Valid OAuth Redirect URIs must include `https://veosystem.vercel.app/api/auth/callback/facebook`. This dashboard setting is separate from the webhook subscription. The primary app's App Domains must also include `veosystem.vercel.app`.

The primary app's App Domains already includes the new hostname. The Login redirect allowlist still needs dashboard confirmation because no browser is connected. Its privacy policy URL currently uses `http://veosystem.vercel.app/`; change it to `https://veosystem.vercel.app/` in the dashboard. Meta rejected the API attempt to update that app setting with permission error code 10. No authentication, Page token or application signing secret was rotated.

## Local scheduler

Follow [local cron setup](local-cron.md) to relink and restart the laptop scheduler. It checks the production domain and confirms that Vercel cron definitions are removed before admitting jobs.

Scheduling on the laptop still invokes Vercel functions until the separate production backend migration is accepted. The isolated database pilot does not serve this public domain.

The existing database still reports critical storage status. Its health job can return HTTP 503 and optional imports remain paused even when scheduler authentication and routing are working.
