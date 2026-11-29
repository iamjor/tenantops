# First installation (single host)

Audience: the administrator installing TenantOps on one Linux host with Docker Compose. For updates, see [Deployment and updates](deployment.md). Commands use the Compose project name `tenantops`; keep one project name per installation and use it in every command.

The sequence below builds images before secrets exist, creates fresh protected secrets, starts PostgreSQL, migrates, starts web and worker, and bootstraps the first administrator. It does not create DNS records, tunnels, Microsoft app registrations or tenant permissions.

## 1. Get the source

Clone the repository with a read-only credential that belongs to this host (for example a repository deploy key without write access). Keep the private key on the host. If port 22 is blocked, GitHub also serves SSH on port 443 (`ssh.github.com`); compare first-contact fingerprints with the ones GitHub publishes.

```bash
git clone <repository URL> ~/tenantops
cd ~/tenantops
git rev-parse HEAD
```

Record the commit you install. Never delete an existing checkout to force a clone.

## 2. Preflight

```bash
docker --version
docker compose version
docker ps --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}'
uname -m
free -h
df -h /var/lib/docker
ss -ltn 'sport = :3080'
```

TenantOps images are built for x86_64. The host-tunnel topology listens on `127.0.0.1:3080`; choose another port in `.env` if it is taken. Other applications on the host stay untouched: TenantOps uses its own Compose project, network and volume.

## 3. Build before secret generation

```bash
cd ~/tenantops
if [ ! -e .env ]; then cp .env.example .env; fi
docker compose -p tenantops build
docker run --rm --network none tenantops-web:0.1.0 node --version
docker run --rm --network none tenantops-web:0.1.0 id
id -u
```

The first build can take about ten minutes. No application container starts from this step. The web and worker images run as UID/GID 1000; check that the host user that owns the secret files matches, or adjust ownership in step 5.

## 4. Create fresh installation secrets

Fresh installations only. The subshell stops if `secrets` already exists. Running key generation again on an existing key ring adds a new active key and may require rekeying.

```bash
(
set -eu
umask 077
cd ~/tenantops
mkdir secrets
mkdir secrets/connector

openssl rand -hex 32 > secrets/postgres_password
openssl rand -hex 32 > secrets/app_db_password

printf 'postgres://tenantops_app:%s@tenantops-postgres:5432/tenantops\n' \
  "$(cat secrets/app_db_password)" > secrets/database_url

printf 'postgres://tenantops_owner:%s@tenantops-postgres:5432/tenantops\n' \
  "$(cat secrets/postgres_password)" > secrets/migration_database_url

docker run --rm --network none \
  --mount "type=bind,src=$PWD/secrets,dst=/out" \
  tenantops-web:0.1.0 \
  node dist/cli.mjs generate-key --file /out/keyring.json
)
```

Hex passwords avoid URL-encoding problems. Values are written to protected files and never printed. The `secrets/` directory is ignored by Git and excluded from the Docker build context. Back up the key ring separately: a database backup alone cannot restore encrypted fields.

## 5. PostgreSQL password files and database start

```bash
docker run --rm --network none postgres:18.6-bookworm id postgres
sudo chown 999:999 secrets/postgres_password secrets/app_db_password
sudo chmod 600 secrets/postgres_password secrets/app_db_password
docker compose -p tenantops up -d --wait --wait-timeout 120 tenantops-postgres
```

On a standard rootful Docker host PostgreSQL runs as UID/GID 999. Only the two PostgreSQL password files belong to that user; the database URL files and the key ring stay readable by the web and worker user (UID 1000). On rootless or user-namespaced Docker, check the actual mappings instead of copying these numbers. Compose publishes no PostgreSQL port.

## 6. Migrate and start services

```bash
docker compose -p tenantops --profile tools run --rm tenantops-migrate
docker compose -p tenantops up -d --wait --wait-timeout 120 tenantops-web tenantops-worker
```

For later upgrades, stop the worker before migrating (see [Deployment and updates](deployment.md)).

## 7. HTTPS hostname

Set `APP_BASE_URL` to the HTTPS address users will open and recreate web and worker. The example uses a reserved domain:

```bash
sed -i 's|^APP_BASE_URL=.*|APP_BASE_URL=https://tenantops.example.com|' .env
docker compose -p tenantops up -d --wait --wait-timeout 120 tenantops-web tenantops-worker
```

The DNS name and the tunnel or reverse proxy are configured outside TenantOps. For a Cloudflare Tunnel running on the host, map only the TenantOps hostname to `http://127.0.0.1:3080`; for other topologies see [Deployment and updates](deployment.md#cloudflare-tunnel-topologies).

## 8. Bootstrap the first administrator

```bash
read -r -p "Admin email: " tenantops_admin_email
docker compose -p tenantops exec tenantops-web \
  node dist/cli.mjs bootstrap-admin \
  --email "$tenantops_admin_email" \
  --name "Admin"
```

Open the single-use link privately, set the password, enroll the authenticator and store the recovery codes safely. Do not paste the link, the TOTP seed or recovery codes into chat, Git or screenshots. There are no default credentials.

## 9. Create a workspace

Administrators see every workspace, but a new installation has none. Create a demo workspace to explore the product with synthetic data, or a live workspace for your tenant:

```bash
docker compose -p tenantops exec tenantops-web \
  node dist/cli.mjs create-workspace --name "TenantOps Demo" --mode demo
read -r -p "Demo workspace ID: " tenantops_demo_workspace_id
docker compose -p tenantops exec tenantops-web \
  node dist/cli.mjs load-demo --workspace "$tenantops_demo_workspace_id"
```

A live workspace needs the Microsoft app registrations in [Connector setup](connector-setup.md). Demo data never contacts Microsoft 365.

## Afterwards

- Run the [backup and restore drill](backup-restore.md) before relying on the installation.
- Never run `docker compose down -v`, global prune or host-wide restarts as part of normal operation.
- Organization branding (footer name, logo) is configured in the Administration area; the defaults show only TenantOps.
