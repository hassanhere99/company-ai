# Secrets for docker-compose.prod.yml

The `*.env.example` files here show which variables each service reads. Copy each to the same name without
`.example` and fill it in on the server:

```sh
cd infra/secrets
for f in *.env.example; do cp "$f" "${f%.example}"; done
chmod 600 *.env
```

The real `*.env` files are ignored by git (see `.gitignore`) and must never be committed. Generate every
password with `openssl rand -base64 33`.
