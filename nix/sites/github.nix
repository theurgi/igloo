# GitHub: cloning and fetching over HTTPS, a repository's archive, a
# release's files, and the API, which nix's `github:` inputs and GitHub's CLI
# use.
#
# Without a GitHub grant, this lets data out: a listed host is a tunnel the
# broker cannot see into, so a push to anyone's repository with that person's
# token looks like a clone. A GitHub grant is the safer way to use GitHub: the
# broker answers github.com and api.github.com itself wherever the grant's
# sets reach them, sends a read the grant does not cover with no credential,
# and refuses a write the grant does not cover. A grant reaching both hosts
# leaves this list only downloads to add.
[
  "github.com"
  "api.github.com"
  "codeload.github.com"
  "release-assets.githubusercontent.com"
]
