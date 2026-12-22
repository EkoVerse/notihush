# Security

Please don't report security problems in a public issue. Use [private reporting](https://github.com/EkoVerse/notihush/security/advisories/new) instead.

Include what you found, how to repeat it, and what someone could do with it. Only the latest version gets fixes.

## How logins are protected

- The web app asks GitHub for one permission: `notifications`.
- Logins and notification titles are encrypted with AES-256-GCM. The key is kept outside the database.
- Tokens are only ever sent to GitHub, and are never logged.
- Deleting your account removes your data and cancels the app's access to GitHub.
