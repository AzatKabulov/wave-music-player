# Deploy the Musify API to AWS by hand (EC2 + CloudFront, data on Supabase)

Written 2026-11-29 for the owner to follow without Claude having AWS access. Region: **ap-southeast-2 (Sydney)**. The "new AWS experience" only allows resources in your project's Region, so create everything below in Sydney (CloudFront is global and is fine).

**What you end up with:** a small always-on server (EC2) running the API in a container, an `https://dXXXX.cloudfront.net` address in front of it (the phone app requires HTTPS and refuses raw IP addresses), and your existing Supabase project `pkxnmxyhmotgsrlhvefj` as database, login and music storage. The database tables are already created (migrations 001-005 applied).

**Not included:** your 58 songs and your old account live only on your Windows PC. The online app starts with an empty catalog and a brand-new account until they are uploaded from the PC.

**Cost (Sydney on-demand prices from AWS's public price list, published 2026-11-24):** `t4g.micro` (2 vCPU, 1 GiB, ARM) US$0.0106/hour = about **US$7.74/month**; a public IPv4 address US$0.005/hour = about **US$3.65/month**; a 12 GiB disk about US$1/month (my estimate, not looked up). CloudFront for one person should be inside its free allowance (not verified). Total about **US$12.5/month**, so US$100 of credits lasts roughly 8 months. For comparison `t3.small` would be US$19.27/month on its own. `t4g.nano` (0.5 GiB) is US$3.87/month but is too small to build or comfortably run this API. Prices exclude tax and may change; the EC2 launch screen shows a current estimate.

Console wording in the new AWS experience may differ slightly from what is written here. If a screen looks different, send a screenshot of it.

---

## Part A: Supabase (about 10 minutes, in the Supabase dashboard, project "wave music player")

### A1. Create two private music buckets and two restricted database logins

Dashboard -> **SQL Editor** -> New query. Replace the two passwords first. Use letters and digits only (for example, the output of `openssl rand -hex 24`), so they work inside a connection URL. Write them down in a password manager, **not** in git or chat.

```sql
-- private buckets for audio and artwork
insert into storage.buckets (id, name, public) values
  ('musify-private-audio', 'musify-private-audio', false),
  ('musify-private-artwork', 'musify-private-artwork', false)
on conflict (id) do nothing;

-- two separate logins: one for listeners, one for operator/background work.
-- They must NOT be members of each other's role.
create role musify_api_user  login password 'PASSWORD_ONE_HERE'
  noinherit nosuperuser nocreatedb nocreaterole nobypassrls;
create role musify_api_admin login password 'PASSWORD_TWO_HERE'
  noinherit nosuperuser nocreatedb nocreaterole nobypassrls;
grant music_user  to musify_api_user;
grant music_admin to musify_api_admin;
```

### A2. Create your own account (the API only lets listed accounts in)

Dashboard -> **Authentication -> Users -> Add user -> Create new user**. Enter your email and a password, tick **Auto Confirm User**. Copy the new user's **UID** (a UUID such as `3f2c...`). This goes into `PRIVATE_TEST_USER_IDS` below. Public sign-up and demo accounts are deliberately disabled online.

### A3. Collect five values (keep them in a password manager)

1. **Secret key:** Project Settings -> **API Keys** -> *Secret key* (starts with `sb_secret_`). Never put it in git, chat, or the phone app.
2. **Database host:** click **Connect** (top of the dashboard) -> **Session pooler** -> copy the host, for this project `aws-1-ap-southeast-2.pooler.supabase.com` (copy the exact host from the dialog; other projects can use `aws-0-...`), port `5432`. Use the pooler, not the direct `db.<ref>.supabase.co` host: the direct host is IPv6-only and the EC2 server uses IPv4.
3. **Login names:** with the pooler the user name is `<role>.<project-ref>`, so use `musify_api_user.pkxnmxyhmotgsrlhvefj` and `musify_api_admin.pkxnmxyhmotgsrlhvefj`.
4. **Database CA certificate:** Project Settings -> **Database** -> **SSL Configuration** -> *Download certificate*. Open the file in a text editor; you will paste its contents on the server.
5. **Your user UID** from A2.

The two connection URLs are then:

```
DATABASE_USER_URL=postgresql://musify_api_user.pkxnmxyhmotgsrlhvefj:PASSWORD_ONE_HERE@POOLER_HOST:5432/postgres
DATABASE_ADMIN_URL=postgresql://musify_api_admin.pkxnmxyhmotgsrlhvefj:PASSWORD_TWO_HERE@POOLER_HOST:5432/postgres
```

---

## Part B: AWS console (Region: Asia Pacific (Sydney) ap-southeast-2)

Confirm the Region in the top-right selector first (and in AWS Settings -> your project -> Overview -> Region).

### B1. Launch the server

EC2 -> **Launch instance**:

- Name: `musify-api`
- AMI: **Amazon Linux 2023**, architecture **64-bit (Arm)**. The Arm choice is what makes the cheaper `t4g` type available; the API's dependencies include Arm builds.
- Instance type: **t4g.micro** (if your plan only offers other "Free tier eligible" types, pick one of those; `t3.micro` also works)
- Key pair: **Proceed without a key pair** (you will connect from the browser)
- Network settings -> create a security group with:
  - **HTTP (80) from Anywhere** (CloudFront needs it)
  - **SSH (22) from Anywhere**, only for setup, because the browser terminal connects from AWS addresses. **Delete this rule when setup is finished.**
- Storage: **12 GiB gp3**
- Launch.

### B2. Give it a fixed address

EC2 -> **Elastic IPs -> Allocate Elastic IP address -> Allocate**, then **Actions -> Associate** with `musify-api`. Open the instance and copy its **Public IPv4 DNS** (looks like `ec2-1-2-3-4.ap-southeast-2.compute.amazonaws.com`). Without the Elastic IP the address changes whenever the server stops and starts.

### B3. Put HTTPS in front (CloudFront)

CloudFront -> **Create distribution**:

- Origin domain: paste the Public IPv4 DNS from B2
- Protocol: **HTTP only**, HTTP port **80**
- Viewer protocol policy: **Redirect HTTP to HTTPS**
- Allowed HTTP methods: **GET, HEAD, OPTIONS, PUT, POST, PATCH, DELETE**
- Cache policy: **CachingDisabled**
- Origin request policy: **AllViewerExceptHostHeader**
- Web Application Firewall: not needed. If CloudFront asks you to choose a pricing plan, the Free one is enough for personal testing.

Wait until the status says **Deployed** (5-10 minutes) and copy the **Distribution domain name**, for example `d1234abcd.cloudfront.net`. Your API address is `https://d1234abcd.cloudfront.net`.

---

## Part C: Start the API on the server

EC2 -> Instances -> select `musify-api` -> **Connect -> EC2 Instance Connect -> Connect**. A terminal opens in the browser. Paste each block.

### C1. Install tools and build the image (takes a few minutes)

The first block adds 2 GB of swap, because 1 GiB of memory is tight while building. It survives reboots.

```bash
sudo dd if=/dev/zero of=/swapfile bs=1M count=2048 status=none
sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

Then:

```bash
sudo dnf install -y docker git
sudo systemctl enable --now docker
git clone --branch claude/ecstatic-shannon-m5mvis https://github.com/AzatKabulov/wave-music-player.git
cd wave-music-player/apps/api
sudo docker build -t musify-api .
```

The branch is needed because the Dockerfile has not been merged into `master` yet.

### C2. Save your settings on the server (never in git)

```bash
sudo mkdir -p /etc/musify
sudo nano /etc/musify/api.env
```

Paste this, replace every placeholder, then save (Ctrl+O, Enter, Ctrl+X). `API_PUBLIC_URL` and `APP_ORIGIN` are your CloudFront address from B3.

```
APP_MODE=supabase
HOST=0.0.0.0
PORT=8080
MUSIFY_ONLINE_TEST=1
API_PUBLIC_URL=https://d1234abcd.cloudfront.net
APP_ORIGIN=https://d1234abcd.cloudfront.net
SUPABASE_URL=https://pkxnmxyhmotgsrlhvefj.supabase.co
SUPABASE_SECRET_KEY=PASTE_SECRET_KEY
DATABASE_USER_URL=PASTE_USER_URL_FROM_A3
DATABASE_ADMIN_URL=PASTE_ADMIN_URL_FROM_A3
AUDIO_BUCKET=musify-private-audio
ARTWORK_BUCKET=musify-private-artwork
PRIVATE_TEST_USER_IDS=PASTE_YOUR_USER_UID
```

Now the certificate, then lock both files down:

```bash
sudo nano /etc/musify/supabase-ca.pem      # paste the whole certificate text, save
sudo chmod 600 /etc/musify/api.env /etc/musify/supabase-ca.pem
```

### C3. Run it so it survives reboots

```bash
sudo docker run -d --name musify-api --restart unless-stopped \
  -p 80:8080 --env-file /etc/musify/api.env \
  -e "DATABASE_SSL_CA=$(sudo cat /etc/musify/supabase-ca.pem)" \
  musify-api
sleep 8
sudo docker logs musify-api
curl -s http://localhost/health/ready
```

You should see `Musify API ready at https://d1234abcd.cloudfront.net (supabase)` in the logs and a small `ok` JSON from the curl command.

### C4. Check it from outside, then close the setup door

- Open `https://d1234abcd.cloudfront.net/health/ready` in your phone's browser. It should show an ok message.
- EC2 -> Security groups -> your group -> **Edit inbound rules** -> delete the SSH (22) rule.

---

## Part D: Point the phone app at it

Tell Claude the CloudFront address (it is public, not a secret), or set `EXPO_PUBLIC_API_URL=https://d1234abcd.cloudfront.net` in the Expo environment used by the `online-test` build profile in `eas.json`. Online builds refuse non-HTTPS addresses and raw IPs on purpose. Sign in with the email and password from A2.

## Updating later

```bash
cd ~/wave-music-player && git pull
cd apps/api && sudo docker build -t musify-api .
sudo docker rm -f musify-api
# then run the C3 docker run command again
```

## Troubleshooting

| Symptom in `sudo docker logs musify-api` | Meaning / fix |
| --- | --- |
| `Both restricted database connection URLs are required` | A database URL is missing from `/etc/musify/api.env`. |
| `Production API and app origins require HTTPS` | `API_PUBLIC_URL` / `APP_ORIGIN` must start with `https://`. |
| `Online testing requires valid PRIVATE_TEST_USER_IDS` | The user UID is missing or not a UUID (A2). |
| `self-signed certificate in certificate chain` | Certificate file missing/empty, or the `-e DATABASE_SSL_CA=...` part was left out of `docker run`. |
| `ENETUNREACH` or a timeout to `db.<ref>.supabase.co` | You used the direct database host. Use the Session pooler host (A3). |
| `password authentication failed` | Wrong password or login name; for the pooler it must be `musify_api_user.<project-ref>`. |
| Login errors mentioning superuser / BYPASSRLS / admin role | The two logins were created with other attributes or share a role. Re-run A1 exactly. |
| `docker build` killed / out of memory | Check swap is on (`free -m` shows 2 GB swap; if not, repeat the swap block in C1), then build again. If it still fails, build once on a bigger type (stop the instance, change type to `t4g.small`, build, change back). |
| CloudFront shows 502/504 | Container not running (`sudo docker ps`), or the security group has no HTTP (80) rule. |

## Known limits

- The API does not trust proxy headers (`trustProxy: false`), so behind CloudFront its per-IP rate limit counts CloudFront's address rather than yours. Fine for one person; it must be revisited before sharing the app.
- Everything runs on one server. If it stops, the app is offline until it restarts; `--restart unless-stopped` covers reboots, not hardware failure.
- Free Supabase projects pause after a period of inactivity. A paused database takes the app offline.

## Cleaning up (stops all AWS charges)

CloudFront -> disable then delete the distribution; EC2 -> terminate the instance; Elastic IPs -> **Release** the address (an unattached address is billed). Delete the security group last.
