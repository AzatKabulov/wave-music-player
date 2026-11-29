# Musify online personal test — 2026-10-27

## Status update — 2026-11-19 (hosting API on AWS, data on Supabase)

**Decision (owner):** keep Supabase for Postgres, login and private music storage; run only the Node API (`apps/api`) on AWS. Guidance level: medium. The earlier Render plan below is superseded for the API host; the Supabase/Render project IDs further down belonged to an older Supabase account and do not appear in the currently connected one.

**Done — Supabase project `wave music player`** (ref `pkxnmxyhmotgsrlhvefj`, region `ap-southeast-2`, healthy, API URL `https://pkxnmxyhmotgsrlhvefj.supabase.co`):

- Migrations 001–005 applied to the empty project via the Supabase connector, then recorded in `music.schema_migrations` with the LF-normalized SHA-256 of each file, so `npm run migrate` treats them as applied. The ledger has RLS enabled and no policies on purpose (one expected INFO advisor notice).
- Verified: 29 `music` tables, all with RLS enabled (27 forced from 001, plus `library_pins`), 55 policies, `music_user` / `music_admin` exist as NOLOGIN, no auth users, no storage buckets. Security advisor: only the INFO above.

**Done — API container definition** (`apps/api/Dockerfile`, `apps/api/.dockerignore`, 2026-11-21): Node 24 slim image, production dependencies only, non-root user, listens on `PORT` (8080) with `APP_MODE=supabase`, `HOST=0.0.0.0` and `MUSIFY_ONLINE_TEST=1` defaults, `/health/live` health check, no secrets baked in. The image has **not been built**: this cloud session has no Docker daemon. Checked instead in a scratch copy: `npm ci --omit=dev --ignore-scripts` succeeds (0 vulnerabilities), all modules load including `sharp`, and hosted mode refuses non-HTTPS origins and missing database URLs. That check ran on Node 22; build and run the real image on Node 24 before relying on it.

**AWS resources created from the cloud session (2026-11-29, account `208805232723`, Region `ap-southeast-2`, all tagged `Project=musify-api`):**
EC2 `i-0969b9d885b2d7340` (t4g.micro, Amazon Linux 2023 arm64, 12 GiB encrypted gp3, IMDSv2 required, hop limit 2, CPU credits `standard`, no key pair, no SSH, reached only through Systems Manager); Elastic IP `eipalloc-07962aa67bc4eb177` (13.237.70.94); security group `sg-0565c775f8fc7fe4b` (HTTP 80 only from the CloudFront origin-facing prefix list); IAM role/profile `musify-api-ec2` (SSM core + read `/musify*` parameters); CloudFront `E5ZS1LKDKP5XE` = `https://d1y2zs0m7mg9m1.cloudfront.net` (origin = the Elastic IP DNS name over HTTP 80, caching disabled, all methods). The image `musify-api` (338 MB) was built on the instance from this branch. `/usr/local/bin/musify-start` on the instance reads Parameter Store `/musify/*`, writes root-only env files and (re)starts the container.
Parameter Store already holds the non-secret values `API_PUBLIC_URL`, `APP_ORIGIN`, `SUPABASE_URL`, `AUDIO_BUCKET`, `ARTWORK_BUCKET`. **Update 2026-11-29 (later):** the free Supabase project had been auto-paused after a week idle; it was restored (took several minutes) and the schema was intact. Created through the connector: private buckets `musify-private-audio` / `musify-private-artwork`, and the restricted logins `musify_api_user` (member of `music_user`) and `musify_api_admin` (member of `music_admin`) with random passwords (these passwords appear in that session's tool logs; rotate with `alter role ... password` and `put-parameter --overwrite` if desired). Verified from the instance: both logins connect with verified TLS and `set local role` works. **This project's shared pooler host is `aws-1-ap-southeast-2.pooler.supabase.com:5432`** (`aws-0-...` answers "tenant/user not found"). `DATABASE_USER_URL`, `DATABASE_ADMIN_URL` and `DATABASE_SSL_CA` (Supabase `prod-ca-2021.crt`, verified against the pooler) are stored as SecureStrings. `/usr/local/bin/musify-dbtest` re-runs the login check without printing secrets.
**Still to be entered** (never via chat): `SUPABASE_SECRET_KEY` (SecureString, owner enters it; the connector cannot read it) and `PRIVATE_TEST_USER_IDS` (the owner creates a Supabase Auth user, then the UID is looked up in `auth.users` and stored). Then run `musify-start` through Systems Manager Run Command; until both exist it prints `MISSING PARAMETERS` and starts nothing. Free plan: ~US$99.99 credits left, plan period ends 2027-05-12.
Cost clean-up: delete the CloudFront distribution (disable first), terminate the instance, release the Elastic IP, delete the security group, then the IAM role/profile and the `/musify` parameters.

**Manual path (2026-11-29):** because the AWS sign-in from the cloud session could not be completed, `tasks/aws-manual-deployment.md` is a step-by-step guide for the owner to deploy the API themselves (EC2 + CloudFront in `ap-southeast-2`, data on Supabase). Its Supabase part covers items 2-4 below; AWS items 1 and 5 are done by the owner following that guide.

**Not done yet:**

1. **AWS access.** The AWS MCP connector is not installed in the Claude account, and the session's `AWS_*` variables are inert placeholders (`sts get-caller-identity` returns `InvalidClientTokenId`). The AWS Region and the plan (Free/Paid) are unconfirmed, and `docs.aws.amazon.com` is blocked by the session network policy. No AWS resource exists.
2. **Runtime roles.** Create separate LOGIN roles for the API per `replica/backend.md` step 3 (grant `music_user` only to the listener login and `music_admin` only to the operator login). Their passwords belong in AWS-side secret storage, not in the repo.
3. **Server env for the API:** `APP_MODE=supabase`, `API_PUBLIC_URL`, `APP_ORIGIN`, `DATABASE_USER_URL`, `DATABASE_ADMIN_URL`, `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `PRIVATE_TEST_USER_IDS`, `MUSIFY_ONLINE_TEST=1`. Never put these in git or an `EXPO_PUBLIC_` variable.
4. **Private buckets and data.** Create `musify-private-audio` and `musify-private-artwork` through the Storage API. The 58 recordings (~215 MB) and the owner account live only on the owner's Windows PC (`apps/api/data/personal-*`, gitignored), so the upload and the account transfer need that PC.
5. **Host the API on AWS** (service choice depends on the confirmed Region/plan; the API needs one always-on process with HTTPS, see `replica/backend.md` step 7). Keep it in or near `ap-southeast-2` if the AWS Region allows.
6. **Client:** set `EXPO_PUBLIC_API_URL` to the HTTPS API origin, build the `online-test` EAS profile, publish the Expo Go preview, and test on cellular with the PC off.

Nothing in this repo is deployed yet; do not describe the app as online until step 6 passes.

**Deferred by the owner:** “we will do deployment later let's stick with improvement firsty.” Stop hosting setup, source uploads, credential collection and new remote services. Resume the improvement plan and the uncommitted V19.2 player-context slice. Pending GitHub sign-in / Supabase credential questions are no longer required now. Retain the free project and prepared files as a checkpoint; do not claim deployment is live.

## Scope and authorization

The owner authorized a PC-independent Expo Go preview with an online backend and music storage. Free plans only; personal testing by the owner; the existing 58 recordings; no public launch, store submission or payments. Keep the accepted 0.2.4 player direction and preserve local accounts, saved music, playlist and queue IDs.

The owner confirmed Supabase organization **kabulov** (`sgsgxcjvhejgdykjsptb`) and Render workspace **Musify** (`tea-dbg50k0m7kps73be4sc0`). Both integrations are connected. Expo CLI confirms the existing `azatkabulov` account.

## Created online

- Supabase project **musify-personal-test**, ref `dhsykpogvbnapgcforkd`, Singapore, healthy. Quoted project cost: **$0/month**.
- API URL: `https://dhsykpogvbnapgcforkd.supabase.co` — this is the Supabase platform URL, NOT Musify's application API URL.
- Application migrations 001–004 applied through Supabase. A separate runtime migration ledger contains the original file checksums, with application roles denied access and RLS enabled.
- Security advisor returned no findings after application migrations. No local database, accounts or recordings have been uploaded yet.
- No Render service or Git remote has been created. No EAS Update has been published. No replacement online APK has been submitted.
- After adding the private runtime ledger, the security advisor reports one **INFO** notice: `music.schema_migrations` has RLS enabled without an application policy. This is intentional fail-closed behavior: all application-role grants are revoked and only the migration owner accesses it. No ERROR or WARN findings. [Advisor explanation](https://supabase.com/docs/guides/database/database-linter?lint=0008_rls_enabled_no_policy).

## Prepared code

- `render.yaml`: free Node 24 API, Singapore, external Supabase database/storage, `/health/ready`, automatic deployments disabled, secret values supplied separately. Never place PGlite or audio files on Render's ephemeral disk.
- `MUSIFY_ONLINE_TEST=1` requires explicit UUIDs in `PRIVATE_TEST_USER_IDS`, disables demo/public registration and rejects other authenticated accounts. Fixtures remain hidden.
- Supabase artwork delivery uses short-lived signed storage requests internally; signed provider URLs stay on the server. Reads are bounded to 10 MiB, validate MIME/size and reject redirects. Upload precomputed 128/320/768 JPG variants using `cloudArtworkKey`, alongside the original files, before opening the app.
- `eas.json` has a separate `online-test` APK profile using the preview environment. Set `EXPO_PUBLIC_API_URL` in that environment only after the Musify API is live.
- `EXPO_PUBLIC_ONLINE_TEST=1` rejects LAN/HTTP/credential-bearing API URLs and conflicts with the LAN flag. Android package stays `com.local.musifytest`; online builds disable cleartext HTTP.
- No Expo updates configuration/dependency was added yet. Verify actual Expo Go manifest compatibility against SDK 58 before publishing; current Expo documentation and EAS CLI comments differ about runtimeVersion compatibility. Do not blindly configure a fingerprint runtime and promise Expo Go support.

## Verification

- API regressions: **45/45 passed**, including account isolation, private-test admission, playback-source compatibility, local artwork and media ranges. Evidence: workspace `work/online-api-tests.log`.
- New configuration test passes: `node --test scripts/online-config.test.mjs`.
- Lint and TypeScript pass: `work/online-lint.log`, `work/online-typecheck.log`.
- The independent, uncommitted V19 player-header frontend remains work in progress. Its browser cold `/player` reload hangs before DOMContentLoaded and shows a blank page. Changing navigation readiness did not resolve it. Latest run stopped at the first failure; do not claim those four flows pass or include this frontend in a hosted release yet. Use the committed 0.2.4 frontend as the release baseline with the tested hosting/backend changes. Do not discard the uncommitted work.
- No physical-device or live streaming verification for the online setup yet.

## Next steps

1. GitHub is now **connected and verified** as `AzatKabulov`; repository tools appeared and account/repository reads succeeded. No Musify repository exists. The connector cannot create repositories, so the in-app GitHub `/new` page was opened; it requires a separate web sign-in. That tab is marked for handoff and the owner was asked to sign in there or create the private repository themselves. No source has been uploaded anywhere new. Render separately needs private repository deployment access.
2. Create a private source repository from the reviewed committed baseline. Exclude `.env*`, databases, personal audio/artwork, APKs, account exports, keys and Git history. The existing mobile `.easignore` excludes the backend; it is not the backend repository's deployment ignore list.
3. Supabase connector does not expose the server key or pooler host. A private input template is outside Git at workspace `work/musify-online-setup.env`. The owner must supply `SUPABASE_SECRET_KEY` and `SUPABASE_POOLER_URL` from the dashboard. The latter can retain its `[YOUR-PASSWORD]` placeholder: no administrator password is needed, because the connected SQL tools can provision separate runtime roles, and their generated credentials replace the placeholder. Never print values or copy them into chat/source.
4. Provision separate restricted database login roles per `replica/backend.md`; create private storage buckets through the official Storage API; disable provider-level public sign-ups. Never use the migration/postgres login as the runtime identity.
5. Take a fresh consistent local backup before data transfer. Transfer the owner account through the Auth admin API, preserving its UUID, and handle the local scrypt → managed-auth password transition explicitly. Preserve track, library, playlist, item, session, installation and queue IDs. Do not silently replace the owner's library with a fresh account. Import compatible metadata, then upload and verify the 58 recordings/artwork and generated variants. Local originals remain intact.
6. Create Render's free service with the private source and reviewed server-only environment values. Run readiness, anonymous/admitted/other-user access checks, private bucket checks, snapshot/search, artwork, audio HEAD/Range, seek and lease revocation checks against HTTPS.
7. Configure and publish the Expo Go-compatible preview with the real HTTPS API; inspect the served update manifest. Build an Android online APK with the same test package and signing certificate. Do not overwrite the verified LAN APK aliases until the new APK is checked.
8. Test on cellular with the PC and local services off. Only this confirms the requested independence. Ask the owner to verify iPhone and Android playback/motion; do not claim device evidence from exports or browser checks.

## Subsequent connection check

Both values in the private `work/musify-online-setup.env` template were blank at the connection check. No secrets were printed. The original migration-URI field was replaced only if still blank, with `SUPABASE_POOLER_URL`, avoiding any request for the administrator's database password. A backend-only archive was prepared from committed source `4b73385` at `work/online-release/4b73385-api.tar`: 33 entries, SHA256 `ef3be2e5b417a3f786529f0a4100e480e6ec4356bcc177565e6e64a2ea8dd2ef`. Its membership was checked to exclude audio, APKs, databases, personal media, credentials, node_modules and Git history. It includes API source, migrations, manifests, the empty environment example and render.yaml.

Render CLI is absent. Public-schema validation was attempted, but the app's existing Ajv validator supports an older JSON Schema draft than Render's current 2020-12 schema. This is a tooling limitation; the Blueprint has **not** passed schema/platform validation. Use a draft-2020-12-capable validator or Render CLI >=2.7 before deployment. Do not suppress schema features to obtain a pass. No application dependencies were changed for this check.

## Free-plan behavior and rollback

Render sleeps after 15 minutes without traffic and can need about a minute to wake; Supabase Free may pause after a week of inactivity. Supabase includes 1 GB object storage; local top-level media currently totals 214,526,458 bytes. Verify usage and service wake-up behavior rather than promising always-on performance. Do not add paid resources or keep-alive traffic to circumvent free-plan limits.

Retain the local database/media and verified Android 0.2.4 APK as rollback. A deployment is incomplete until both the HTTPS backend and Expo preview work with the PC off.

Sources: [Render free instances](https://render.com/docs/free), [Supabase Free allowances](https://supabase.com/pricing), [Expo SDK 58 updates](https://docs.expo.dev/versions/v58.0.0/sdk/updates/#testing), [Expo runtime compatibility](https://docs.expo.dev/build/updates/).
