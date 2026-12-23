# Host the web app yourself

The web app runs on Cloudflare Workers with a D1 database and a queue.

## On your computer

1. Create `web/.dev.vars` (Git ignores it):

   ```
   SITE_URL=http://localhost:8787
   GITHUB_CLIENT_ID=your OAuth app's client ID
   GITHUB_CLIENT_SECRET=your OAuth app's client secret
   TOKEN_KEY=32 random bytes in base64url
   ```

   Make a key with `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`.

2. [Create a GitHub OAuth app](https://github.com/settings/applications/new) with the callback address `http://localhost:8787/auth/callback`.

3. Create the database and start:

   ```sh
   npx wrangler d1 migrations apply notihush --local --config web/wrangler.jsonc
   npm run web:dev
   ```

On Windows, a very long folder path can stop the local database from opening. Move the project to a shorter path if that happens.

## On Cloudflare

1. Create the database and queue:

   ```sh
   npx wrangler d1 create notihush
   npx wrangler queues create notihush-checks
   ```

2. In `web/wrangler.jsonc`, set your `database_id`, `SITE_URL` and `GITHUB_CLIENT_ID`, and add your address under `routes`.

3. Add the two secrets. Each command asks for the value, so it never lands in a file:

   ```sh
   npx wrangler secret put GITHUB_CLIENT_SECRET --config web/wrangler.jsonc
   npx wrangler secret put TOKEN_KEY --config web/wrangler.jsonc
   ```

4. Prepare the database and publish:

   ```sh
   npx wrangler d1 migrations apply notihush --remote --config web/wrangler.jsonc
   npm run bundle
   npx wrangler deploy --config web/wrangler.jsonc
   ```

Keep `TOKEN_KEY` safe. If you lose or change it, everyone has to sign in again and old history titles can't be read.

The AGPL licence asks you to offer your source code to the people who use your copy.
