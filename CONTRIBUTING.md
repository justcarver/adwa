# Contributing to ADWA

For bugs, include the commit or release, browser, installation method, steps to reproduce, and expected and actual results. Use fictional accounts and workouts. Remove personal details from screenshots and logs. Follow [SECURITY.md](SECURITY.md) for vulnerabilities.

## Local checks

Use Node.js 24 or later. No dependency installation is needed. Install ffmpeg to exercise real audio conversion.

```sh
npm run check
npm test
```

For interface changes, run the relevant [browser tests](README.md#development-and-verification) with Chromium. For offline changes, include a reconnect test and check for duplicate records. Use a temporary data directory for manual experiments.

## Pull requests

Describe the user-visible change and list the checks you ran. Include a regression test for bug fixes. Flag changes to stored data, migrations, provider requests or offline queues so reviewers can check upgrade and recovery behavior. Document the origin and license of any new assets.
