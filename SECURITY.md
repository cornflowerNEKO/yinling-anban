# Security Policy

## Reporting

Please report security issues through **GitHub Security Advisories** for this repository. Do not open a public issue with exploit details or real credentials.

## Secret handling

- Never commit `.secrets.json`, `backend/ai-config.json`, `backend/data/`, `project.private.config.json`, or any file containing API keys, AppSecret, session secrets, private keys, or user data.
- The cloud functions read secrets from the cloud database `_secrets/_singleton`; environment variables can override them.
- If a secret was committed or shared, rotate it immediately. Removing it from a later commit does not remove it from git history.

## Data

- The public repository contains demo/mock data only.
- Do not commit real elder profiles, phone numbers, addresses, health records, photos, openid/unionid lists, or production database exports.
- `backend/data/` is a local runtime directory and is gitignored.

## Local backend warning

`backend/` is a development/demo server. It does not enforce production authentication. Do not expose it to the public internet; use the cloud functions with proper auth for production.
