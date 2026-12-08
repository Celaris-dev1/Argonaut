---
name: defensive-security-checks
description: Secret scanning with TruffleHog and crt.sh subdomain lookup for code and domains the user owns or is authorized to assess.
when-to-use: before publishing a repo, after a credential leak, or when mapping a domain's certificate-transparency footprint
---

# Defensive Security Checks

Authorized scope: the user's own code/domains, bug-bounty in-scope targets,
CTF, or systems with explicit permission.

## Secret scanning

Use TruffleHog if available, otherwise suggest installing it from
github.com/trufflesecurity/trufflehog (verify release checksums):

```bash
trufflehog filesystem <path> --no-verification
trufflehog git file://<repo> --no-verification
```

Default to `--no-verification` (verification calls providers with found
credentials). Never print found secret values; report detector, file, line,
and recommend rotation — a committed secret is burned even if later deleted.

## Subdomain lookup

```bash
curl -s "https://crt.sh/?q=%25.<domain>&output=json"
```

Parse `name_value` fields for unique hostnames. crt.sh often returns 502;
retry later instead of hammering.
