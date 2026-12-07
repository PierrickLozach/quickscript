# Amazon Bedrock for Quickscri.pt: no AWS key anywhere

The Worker is its own identity provider (OIDC). It signs a short identity token with a private key it
holds as a secret, and Amazon STS trades that token for 15-minute credentials of one IAM role. That
role may only call the two models the site uses. There is no access key to leak, rotate or commit.
(How it works: `site/src/aws.js`. The review: `SECURITY.md`.)

## The two policy files

`trust-policy.json` says who may use the role (only this Worker's identity token) and
`permissions-policy.json` says what the role may do (call two models, nothing else). Both contain
`<ACCOUNT_ID>`: replace it with your own 12-digit AWS account number before you use them (the number is
not published in this repository).

## Setting it up

1. In IAM, add an **OpenID Connect provider** for the Worker's address (`AWS_OIDC_ISSUER` in
   `site/wrangler.jsonc`), audience `sts.amazonaws.com`.
2. Create a role with `trust-policy.json` as its trust policy and `permissions-policy.json` as its
   permissions. Call it `quickscript-bedrock`.
3. Give Cloudflare the role's address. It holds your account number, so it is a **secret**, not a
   variable in `wrangler.jsonc`:

       cd site
       printf 'arn:aws:iam::<ACCOUNT_ID>:role/quickscript-bedrock' | npx wrangler secret put AWS_ROLE_ARN

4. The Worker's private signing key is the secret `AWS_OIDC_KEY`, and the matching public key is the
   variable `AWS_OIDC_PUBLIC_JWK` in `site/wrangler.jsonc` (a public key, safe to publish).
5. Enable the two models in Bedrock for the region `AWS_REGION` (`us-west-2`).

Without `AWS_ROLE_ARN` Bedrock is simply off: summaries are written by Workers AI (Gemma), and the
speech recognition that falls back to Voxtral answers "AI busy" when Whisper's free daily allowance is
spent.
