---
name: redteam-tools-index
description: Index of red-team tool categories (recon, initial access, privilege escalation, lateral movement, persistence, exfiltration, defense evasion) from the A-poc/RedTeam-Tools collection, for authorized pentest, bug bounty, CTF, and security research.
when-to-use: when planning an authorized engagement and choosing tools by phase
---

# RedTeam Tools Index

Reference collection: https://github.com/A-poc/RedTeam-Tools — a curated
list of 150+ tools and resources by phase. Consult it when selecting tools
for an authorized engagement; install tools from their official repos,
verify checksums/signatures, and prefer source builds over opaque binaries.

Typical phase mapping when planning:

- **Recon / OSINT:** attack-surface mapping, subdomain enumeration
  (crt.sh + probing), technology fingerprinting.
- **Initial access:** phishing simulation frameworks, payload generation —
  only with written authorization and agreed rules of engagement.
- **Privilege escalation / lateral movement:** enumeration scripts,
  credential-access tooling in lab or scoped environments.
- **Persistence / defense evasion:** study techniques to test detections;
  document what was planted and remove it after the engagement.
- **Exfiltration / C2:** simulate with canary data, never real user data.

Always confirm scope and authorization first, keep an activity log, and
clean up artifacts. Pair with the topic skills in this bundle (hack-skills)
for technique depth and with defensive-security-checks for secret scanning.
