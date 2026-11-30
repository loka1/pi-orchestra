# Installation

## As a pi package

```bash
pi install git:github.com/loka1/pi-orchestra
# or from npm
pi install npm:@loka1/pi-orchestra
```

Add `-l` to install into the current project (`.pi/settings.json`) instead of your
personal settings. Reload an open session with `/reload`.

`npm:@loka1/pi-orchestra` resolves from the npm registry; `git:` always tracks the
repository, so it is the way to get unreleased commits or to install before a
version is on npm. Releases carry the same tarball as an asset, which installs
from a file path:

```bash
gh release download v0.5.0 --pattern '*.tgz'
pi install ./loka1-pi-orchestra-0.5.0.tgz
```

## Try it without installing

```bash
pi -e git:github.com/loka1/pi-orchestra
```

The `-e` form loads the extension for one invocation. Workers are spawned as
`pi --no-extensions -e <the same extension file>` when `workerIsolation` is on,
so `orchestra_ask` works there too.

## From a checkout

```bash
git clone https://github.com/loka1/pi-orchestra
pi install ./pi-orchestra          # global
pi install ./pi-orchestra -l       # project-local
```

## Requirements

- pi with the extension API (1.6 or newer is what this was built against)
- a working `pi` on `PATH`, or `workerCommand` in config
- a model/provider already configured for pi — workers inherit it by default

## Verify

```text
/orchestra
```

prints `No run yet…` in a fresh project, which means the extension, its tools and
the `/orchestra` command are loaded.

## Uninstall

```bash
pi remove git:github.com/loka1/pi-orchestra
```

State under `.pi/orchestra/` is left alone; delete that directory to forget a
project's runs.
