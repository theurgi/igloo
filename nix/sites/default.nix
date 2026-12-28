# The lists of sites igloo ships: names for hostnames that go together, which
# a layer's `network` names as `"@name"`. Defining one lets nothing through: a
# VM reaches a list's hosts only where its policy names the list. The CLI
# reads these beneath the user layer's, as JSON from its own package, and the
# flake exports them as `siteLists` for anyone to read or copy.
#
# A host added to one of these widens what every project naming the list
# reaches, so a release that adds one says so in its notes.
# `scripts/site-lists.ts` runs each list's tools through a proxy that records
# the hosts they reach, and fails on one outside the list.
{
  cargo = import ./cargo.nix;
  docker-hub = import ./docker-hub.nix;
  github = import ./github.nix;
  go = import ./go.nix;
  nix = import ./nix.nix;
  npm = import ./npm.nix;
  playwright = import ./playwright.nix;
  pypi = import ./pypi.nix;
  uv-python = import ./uv-python.nix;
}
