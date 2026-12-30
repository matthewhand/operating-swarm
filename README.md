# Operating Swarm

Operating Swarm is a harness manager dressed as a familiar AI chat app — one workspace for native CLI agents, API providers, remote harnesses and teams.

**Alpha candidate.** This repository contains the source for the next alpha. Integrations vary in capability and maturity; the presence of a provider or model in a selector does not establish that it can run, resume, or expose every feature. See [feature status](FEATURE_STATUS.md) and [the changelog](CHANGELOG.md). No public package or deployment is implied by this source snapshot.

## Get started

Requirements: Docker with a recent Docker Compose plugin. For source development, see [DEVELOPMENT.md](DEVELOPMENT.md).

```sh
cp .env.example .env
```

Set your own strong `DJANGO_SECRET_KEY` and `API_AUTH_TOKEN` in `.env`, and restrict `DJANGO_ALLOWED_HOSTS` to the hosts you actually use. For local-only evaluation, use localhost and loopback; in your local copy of `docker-compose.yml`, bind the Swarm port as `127.0.0.1:8000:8000` rather than exposing it on every interface. Keep your `.env` out of Git.

```sh
docker compose up --build --detach --wait
docker compose exec swarm python manage.py createsuperuser
```

Open [http://localhost:8000](http://localhost:8000), sign in and configure a provider you have access to. Do not expose the instance outside your trusted network until authentication, HTTPS and access restrictions have been configured and verified.

## How it works

| Seat kind | What runs the work |
| --- | --- |
| **CLI** | A configured native command-line harness, using its own supported model and session behavior; ACP can be a transport for compatible harnesses. |
| **API** | A configured API provider via the OpenAI Agents SDK (`openai-agents`) and available application integrations. |
| **Remote** | A configured remote harness or service, through its adapter and that integration's supported API and session capabilities. |
| **Team** | A roster of agents with roles and coordinated workflow. |

ACP is a protocol, not an extra seat kind. A persona describes an agent's behavior, not its provider. Model discovery, session resume, tools, background activity and direct team access depend on the selected integration. The UI should make unsupported or unverified capabilities visible rather than invent them.

- [WebUI user guide](docs/guides/user-guide.md)
- [CLI](docs/cli.md) and [remote harnesses](docs/REMOTE_HARNESSES.md)
- [Documentation](docs/README.md) and [architecture](docs/architecture/seats-harnesses-personas.md)
- [Kind bases](docs/adr/005-kind-bases.md) and [developer guide](docs/developer/README.md)
- [Provider contract](docs/PROVIDER_PLUGIN_CONTRACT.md)
- [Configuration](CONFIGURATION.md) and [authentication](docs/AUTH.md)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [DEVELOPMENT.md](DEVELOPMENT.md). Report reproducible behavior, the provider and version you tested, and whether it was a live integration or a fixture. Do not include credentials, private conversation contents or screenshots of personal data.

## License

[MIT](LICENSE). See [NOTICE](NOTICE) for third-party attribution.
