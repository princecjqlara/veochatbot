# VEO Facebook Page authorization

Sign in with your VEO workspace account, then start the Facebook connection from the Pages screen.

In the [VEO Meta app settings](https://developers.facebook.com/apps/1303511521581652/fb-login/settings/), add the exact production redirect URI:

```text
https://veoworkspace2.vercel.app/api/auth/callback/facebook
```

Add `veoworkspace2.vercel.app` to App Domains. Set `FACEBOOK_CLIENT_ID=1303511521581652` and use the matching VEO app secrets. For local testing, register `http://localhost:3000/api/auth/callback/facebook` separately.

See [production domain configuration](docs/production-domain.md) for webhook settings.
