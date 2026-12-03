# Client on AWS: the safe basics

- **Situation:** "the client wants it on their AWS account", a bank or enterprise that only allows AWS, we were given the root password, "which region", the first AWS bill surprised everyone, an S3 bucket that turned out public, port 22 open to the world in a security group, RDS or Postgres on EC2.
- **Skip when:** the project is on our default VPS provider (`devops/vps-setup.md`); the client has its own cloud team with landing-zone rules (follow theirs, keep the app rules); another cloud (the same principles map to GCP and Azure, the names differ).
- **Decision:** the account belongs to the client (their company email, their card, root locked away with MFA and no access keys), and we get named IAM Identity Center users; the app is the same shape as on a VPS: one EC2 instance from Ubuntu LTS in a public subnet with an Elastic IP, IMDSv2 required, an instance role instead of access keys, a security group open only on 80/443, admin access through SSM Session Manager, encrypted EBS, Postgres on the instance or RDS when the client pays for managed backups, S3 with account-level Block Public Access; budgets and cost alerts exist before the first resource, and every resource carries `Client` and `Env` tags.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any client account: root MFA and no keys, named users, IMDSv2, no public SSH, Block Public Access, a budget alert |
| Standard | Production: RDS or tested backups to a second account or provider, CloudTrail trail to S3, Cost Anomaly Detection, tags, GitHub OIDC role for deploys |
| Advanced | Enterprise or regulated: Organizations with separate prod and staging accounts, infrastructure as code with locked state, GuardDuty, AWS Config rules |

## Rules

### Minimum — always, never cut

- Root user: hardware or app MFA, no access keys, recovery email on the client's company domain, used only for account-level tasks. A root password sent to us is changed with the client the same day.
- Humans sign in through IAM Identity Center (or IAM users with MFA when the client refuses it), one per person, removed when the engagement ends. No shared logins, no long-lived access keys on laptops.
- The app gets AWS permissions from an instance role scoped to its bucket and services; `~/.aws/credentials` on a server is never used.
- IMDSv2 required with hop limit 1 on every instance (account default and per instance), so an SSRF in the app cannot read the role's credentials (`security/ssrf.md`).
- Security group: 80 and 443 from anywhere (or only from Cloudflare ranges, `devops/cloudflare-ddos-waf.md`); no rule for 22, 5432 or the app port. Shell access by SSM Session Manager; the OS hardening of `devops/vps-setup.md` still applies.
- EBS encryption by default enabled in the region before creating volumes; S3 Block Public Access on at account level; buckets private (`devops/object-storage-s3.md`).
- A monthly budget with alerts at 50%, 80% and 100% to the client and to us, created before any other resource.
- Region chosen with the client from latency tests and residency rules (`architecture/data-residency-multi-region.md`); as of this writing AWS has no region in Egypt (check the current region list), so the choice and its legal basis are recorded as a dated row confirmed by the client's lawyer.

### Standard — adds

- Postgres: on the instance with `devops/postgres-ops.md` and backups to a second account or provider (`devops/backups-restore.md`), or RDS with automated backups (7–35 days), deletion protection, not publicly accessible, in private subnets reachable only from the app's security group.
- No NAT Gateway for a one-instance app (the instance sits in a public subnet behind its security group); NAT Gateways bill per hour and per GB and are the most common surprise.
- One Elastic IP per instance; public IPv4 addresses are billed by the hour, so unattached ones are released.
- CloudTrail trail to a separate S3 bucket; Cost Anomaly Detection on; tags `Client`, `Env`, `Owner` activated as cost-allocation tags.
- Deploys from GitHub Actions through an OIDC role trusted only for `repo:<owner>/<repo>:environment:production` (`devops/ci-secrets.md`), not stored keys.
- Email through SES in the same region, out of the sandbox only after SPF, DKIM and DMARC (`devops/email-deliverability-dns.md`).

### Advanced — adds

- Separate accounts for production and staging under AWS Organizations, with consolidated billing on the client's side.
- Terraform or OpenTofu for every resource, state in S3 with locking, applied from CI only.
- GuardDuty and a small set of AWS Config rules (public buckets, open security groups, unencrypted volumes) alerting to the owner's channel.

## Edge cases

| Case | Expected behaviour |
|---|---|
| The client emails the root password and there is no MFA | Sign in once with them on a call, enable MFA on their device, create our named users, change the password; root is not used again |
| SSRF in the app requests `http://169.254.169.254/latest/meta-data/iam/` | The app's outbound guard refuses `169.254.0.0/16` first (`security/ssrf.md`); behind it, IMDSv2 answers a tokenless `GET` with `401`, and hop limit 1 keeps a container from fetching a token; no credentials leak |
| Someone adds `0.0.0.0/0` on port 22 "to debug" | Not needed (SSM); at Advanced a Config rule alerts within minutes; at Standard the monthly review of security groups removes it |
| A bucket policy grants `"Principal": "*"` | Account-level Block Public Access ignores public policies and ACLs; the object stays private |
| First bill is 3× the estimate because of a NAT Gateway and idle IPs | The 50% budget alert fired mid-month; NAT removed, unattached Elastic IPs released, tags show which resource cost what |
| The client's card fails and AWS warns of suspension | Billing alerts go to the client's finance address and to us; backups in a second account or provider survive a suspension |
| Data at 100×: traffic grows from 10 to 1,000 requests/s | Resize the instance (stop/start keeps the Elastic IP), then the multi-server pattern (`devops/scaling-out-multi-server.md`) with an ALB; RDS read replica only for measured read load |
| Twice / parallel: two people change the same security group or apply Terraform at once | Console changes are recorded in CloudTrail; at Advanced the state lock makes the second `apply` wait or fail, never interleave |
| A former contractor still has an IAM user | Identity Center users are removed at offboarding; the quarterly access review lists users with last sign-in and removes stale ones |
| Another of the client's apps in the same account | Our instance role's policy names only our bucket's ARN and our own resources; a call on theirs gets `AccessDenied` from AWS |

## Example — Standard, AWS CLI baseline for a new region

```bash
set -euo pipefail
Region="$1"
Account=$(aws sts get-caller-identity --query Account --output text)
[[ "$Region" =~ ^[a-z]{2}-[a-z]+-[0-9]$ ]] || { echo "bad region"; exit 1; }

aws iam get-account-summary --query 'SummaryMap.AccountAccessKeysPresent' --output text | grep -qx 0 || { echo "root has access keys"; exit 1; }
aws s3control put-public-access-block --account-id "$Account" \
  --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
aws ec2 enable-ebs-encryption-by-default --region "$Region"
aws ec2 modify-instance-metadata-defaults --region "$Region" --http-tokens required --http-put-response-hop-limit 1

Sg=$(aws ec2 create-security-group --region "$Region" --group-name app-web --description "app web" --query GroupId --output text)
aws ec2 authorize-security-group-ingress --region "$Region" --group-id "$Sg" --protocol tcp --port 443 --cidr 0.0.0.0/0
aws ec2 authorize-security-group-ingress --region "$Region" --group-id "$Sg" --protocol tcp --port 80 --cidr 0.0.0.0/0
aws ec2 create-tags --region "$Region" --resources "$Sg" --tags Key=Client,Value=acme Key=Env,Value=prod
```

Run it as a named admin, not root. The instance is launched with this security group, an instance profile holding `AmazonSSMManagedInstanceCore` plus a policy for its own bucket, and `--metadata-options HttpTokens=required,HttpPutResponseHopLimit=1`; then `devops/vps-setup.md` runs over an SSM session (its ufw rules stay as a second layer). The budget is created in the Billing console or with `aws budgets create-budget` and a JSON file holding the amount the client approved. Prices, free-tier limits and regional differences change: check the pricing page on the day and keep the estimate with its date in the project memory. Other stacks: GCP uses a project per environment, OS Login and a VPC firewall with the same openings; Azure uses NSGs and Entra ID users.

## Verify

- [ ] `[M]` `aws iam get-account-summary` shows `AccountMFAEnabled: 1` and `AccountAccessKeysPresent: 0`.
- [ ] `[M]` `aws ec2 describe-instances --query 'Reservations[].Instances[].MetadataOptions.HttpTokens'` prints only `required`.
- [ ] `[M]` No security group has 22, 5432 or 3000 open: `aws ec2 describe-security-groups` reviewed; `nmap` from outside shows only 80 and 443.
- [ ] `[M]` A budget with three thresholds exists and a test notification reached both addresses.
- [ ] `[S]` CloudTrail trail is logging to its bucket; a restore from the off-account backup worked.
- [ ] `[A]` Config rules for public buckets and open SSH report compliant.

## Pitfalls

- **Working as root with access keys** → one leaked laptop owns the whole account → named users, root locked.
- **Access keys in the server's env** → keys copied into backups and logs → instance role.
- **Default VPC architecture copied from a tutorial (NAT, ALB, multi-AZ) for a 50-user app** → bill several times the VPS → one instance until load says otherwise.
- **Account opened on our card or email** → the client cannot take over, we pay their bill → client-owned account.

## Related

`devops/vps-setup.md` · `devops/object-storage-s3.md` · `devops/ci-secrets.md` · `architecture/data-residency-multi-region.md` · `security/ssrf.md` · `devops/hosting-cost-control.md`
