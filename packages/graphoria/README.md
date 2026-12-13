# graphoria

The Graphoria command-line interface. The CLI itself ships in
[`@graphoria/server`](https://www.npmjs.com/package/@graphoria/server); this package gives it the
unscoped name, so it runs in an empty directory:

```bash
bunx graphoria init
```

`init` scaffolds a Graphoria project with Docker Compose in the current directory, and
`init --up` starts it too. It is the same command as `bunx @graphoria/server init`.

| Command                       | What it does                                                                                                                                                                                 |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `graphoria init`              | Scaffolds a project: the configuration, a seeded database, and a React frontend, login and a message broker unless you untick them                                                           |
| `graphoria codegen`           | Writes each role's GraphQL schema and OpenAPI document, and the tRPC output types, without starting the server ([Codegen](https://github.com/graphoria/graphoria/blob/main/docs/CODEGEN.md)) |
| `graphoria seed-auth`         | Adds a user to the configured auth database                                                                                                                                                  |
| `graphoria -c ./graphoria.ts` | Starts the server from a configuration file                                                                                                                                                  |

`graphoria --help` lists the commands and the server's options.

Start with the [Quickstart](https://github.com/graphoria/graphoria/blob/main/docs/QUICKSTART.md).
