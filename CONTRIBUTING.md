# Contributing

## Tests

```bash
npm ci
npm test
```

The integration tests in `example/` run against a packed copy of the package;
see `.github/workflows/tests.yml` for the steps CI runs.

## Publishing

You need an npm login with publish access to the `@pantheon-systems` scope
(`npm login --scope=@pantheon-systems`, then `npm whoami` to check).

1. Set the version: `npm version patch`, `minor` or `major`.
2. Run `npm test`.
3. Run `npm publish --access public`. `prepublishOnly` builds `dist/` first.
   Scoped packages are private unless published with `--access public`.
4. Check the release with `npm view @pantheon-systems/nextjs-cache-handler`.
